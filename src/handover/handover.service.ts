/**
 * Runs the bot on exactly one side at a time (Dokploy, or a second machine such as the owner's Mac) and moves the
 * data between them through Cloudflare R2.
 *
 * Off unless HANDOVER_HOLDER is set — nothing here runs on a plain deployment.
 *
 * Life cycle of one side:
 *  1. gate     — before anything else starts, wait until we may hold the lease (see lease.mjs). A non-primary
 *                side (the Mac) *asks* the current holder to yield; the primary (Dokploy) just waits its turn.
 *  2. restore  — if R2 holds a newer snapshot than this database, load it before the bot starts.
 *  3. run      — refresh the lease every minute, upload a snapshot every N minutes. If the lease is gone
 *                (someone took over because we looked dead) stop at once and do NOT snapshot — our data is the stale copy.
 *  4. yield    — when asked to hand over (or on any clean shutdown): the caller stops the bot, `finalize()` uploads a
 *                final snapshot and releases the lease.
 * A holder that disappears without releasing is replaced once its heartbeat is `staleMs` old, from the last snapshot.
 */
import { config } from '@/config/index.js';
import { createLogger } from '@/lib/logger.js';
import { createR2, type R2 } from './r2-client.mjs';
import { tryAcquire, heartbeat, release, requestHandover, writeStandby } from './lease.mjs';
import { buildSnapshot, restoreSnapshot, getLocalSnapshotId, SnapshotIncompatible } from './snapshot.js';

const logger = createLogger('handover');

const LATEST_KEY = 'handover/latest.json.gz';
const OLD_BACKUP_PREFIX = 'handover/backups/'; // earlier versions kept copies here; now only the latest snapshot is kept
// Hard ceiling on what we put in R2 (the bucket is budgeted at 1 GB in total; a snapshot is normally well under 1 MB).
const MAX_SNAPSHOT_BYTES = 200 * 1024 * 1024;
// The env overrides exist for the handover tests (seconds instead of minutes); production uses the defaults.
const HEARTBEAT_MS = Number(process.env['HANDOVER_HEARTBEAT_MS']) || 60_000;
const GATE_POLL_MS = Number(process.env['HANDOVER_GATE_POLL_MS']) || 15_000;
const REQUEST_TTL_MS = 10 * 60_000; // a reservation nobody claims lapses after this
const INCOMPATIBLE_RETRY_MS = 10 * 60_000;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export interface HandoverSession {
  readonly holder: string;
  /** Final snapshot + release. Call after the bot has stopped writing. Safe to call once. */
  finalize(): Promise<void>;
}

interface Hooks {
  /** Another side asked for the lease: stop the bot, call finalize(), exit. */
  onYield: (to: string) => void;
  /** The lease is no longer ours: stop the bot immediately; do not call finalize(). */
  onLost: () => void;
}

function makeR2(): R2 {
  const { r2 } = config.handover;
  if (!r2.accessKeyId || !r2.secretAccessKey || !r2.bucket || (!r2.accountId && !r2.endpoint)) {
    throw new Error('HANDOVER_HOLDER is set but R2_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY / R2_BUCKET are not all set');
  }
  return createR2({
    accessKeyId: r2.accessKeyId, secretAccessKey: r2.secretAccessKey, bucket: r2.bucket,
    ...(r2.accountId ? { accountId: r2.accountId } : {}), ...(r2.endpoint ? { endpoint: r2.endpoint } : {}),
  });
}

/**
 * Uploads the snapshot over the previous one: `latest.json.gz` is overwritten, so R2 only ever holds one copy.
 * Refuses (and keeps the previous snapshot) if the new one is implausibly large.
 */
async function uploadSnapshot(r2: R2, me: string): Promise<{ id: string; createdAt: string }> {
  const snap = await buildSnapshot(me);
  if (snap.bytes.length > MAX_SNAPSHOT_BYTES) {
    throw new Error(`Snapshot is ${(snap.bytes.length / 1048576).toFixed(0)} MB, over the ${MAX_SNAPSHOT_BYTES / 1048576} MB limit — not uploaded`);
  }
  await r2.put(LATEST_KEY, snap.bytes, { contentType: 'application/gzip' });
  try {
    for (const key of await r2.list(OLD_BACKUP_PREFIX)) await r2.delete(key); // clear anything older versions left behind
  } catch (err) {
    logger.warn({ err }, 'Clearing old snapshots failed — harmless');
  }
  return { id: snap.id, createdAt: snap.createdAt };
}

/**
 * Blocks until this side holds the lease (and its database matches the newest snapshot), then returns a session.
 * Returns null when handover is not configured.
 */
export async function startHandover(hooks: Hooks): Promise<HandoverSession | null> {
  const me = config.handover.holder;
  if (!me) return null;
  const r2 = makeR2();
  const { staleMs } = config.handover;
  const asker = me !== config.handover.primary && config.handover.autoRequest;

  // ── 1. gate ────────────────────────────────────────────────────────────────
  let lastReason = '';
  let lastLogAt = 0;
  let acquiredLease;
  for (;;) {
    let res;
    try {
      res = await tryAcquire(r2, me, { staleMs, requestTtlMs: REQUEST_TTL_MS });
    } catch (err) {
      logger.warn({ err }, 'Handover: could not reach R2 — retrying');
      await sleep(GATE_POLL_MS);
      continue;
    }
    if (res.ok) {
      if (res.takeover) logger.warn({ me, from: res.takeover }, 'Handover: taking over — the previous holder stopped without releasing, so this resumes from its last snapshot');
      acquiredLease = res.lease;
      break;
    }
    writeStandby(r2, me).catch(() => undefined); // tells the dashboard this side is up and waiting
    if (asker && res.lease.state === 'running' && res.lease.nextHolder !== me) {
      try {
        await requestHandover(r2, me);
        logger.info({ me, holder: res.lease.holder }, 'Handover: asked the running side to hand over');
      } catch (err) {
        logger.warn({ err }, 'Handover: could not write the request');
      }
    }
    if (res.reason !== lastReason || Date.now() - lastLogAt > 5 * 60_000) {
      logger.info({ me, reason: res.reason }, 'Handover: standing by — not starting yet');
      lastReason = res.reason;
      lastLogAt = Date.now();
    }
    await sleep(GATE_POLL_MS);
  }

  // ── 2. restore ─────────────────────────────────────────────────────────────
  try {
    const localId = await getLocalSnapshotId();
    if (acquiredLease.lastSnapshotId && acquiredLease.lastSnapshotId !== localId) {
      const obj = await r2.get(LATEST_KEY);
      if (!obj) throw new Error(`Lease points to snapshot ${acquiredLease.lastSnapshotId} but ${LATEST_KEY} is missing in R2`);
      logger.info({ localId, snapshot: acquiredLease.lastSnapshotId }, 'Handover: loading the newest snapshot into this database');
      await restoreSnapshot(obj.body);
    } else {
      logger.info({ localId }, 'Handover: this database is already current');
    }
  } catch (err) {
    // Never start on data we know is stale or half-restored: hand the lease back and try again later.
    logger.error({ err }, 'Handover: could not bring this database up to date — releasing the lease and retrying later');
    await release(r2, me).catch(() => undefined);
    if (err instanceof SnapshotIncompatible) await sleep(INCOMPATIBLE_RETRY_MS);
    else await sleep(GATE_POLL_MS * 4);
    return startHandover(hooks);
  }

  // ── 3. run ─────────────────────────────────────────────────────────────────
  let stopped = false;
  let snapshotting = false;
  let lastOkAt = Date.now();

  const lost = (why: string): void => {
    if (stopped) return;
    stopped = true;
    clearInterval(hb);
    clearInterval(snap);
    logger.fatal({ me, why }, 'Handover: this side no longer holds the lease — stopping without snapshot');
    hooks.onLost();
  };

  const beat = async (patch?: { lastSnapshotId: string; lastSnapshotAt: string }): Promise<void> => {
    if (stopped) return;
    try {
      const r = await heartbeat(r2, me, patch);
      if (r.lost) return lost(r.lease ? `lease is ${r.lease.state}${r.lease.holder ? ` and held by ${r.lease.holder}` : ''}` : 'lease object is gone');
      lastOkAt = Date.now();
      if (r.yieldTo) {
        stopped = true;
        clearInterval(hb);
        clearInterval(snap);
        logger.info({ me, to: r.yieldTo }, 'Handover: asked to hand over — stopping the bot');
        hooks.onYield(r.yieldTo);
      }
    } catch (err) {
      // R2 unreachable: the other side cannot take over either (it needs R2), so keep running.
      logger.warn({ err, silentForMs: Date.now() - lastOkAt }, 'Handover: heartbeat failed — will retry');
    }
  };

  const takeSnapshot = async (): Promise<void> => {
    if (stopped || snapshotting) return;
    snapshotting = true;
    try {
      const s = await uploadSnapshot(r2, me);
      await beat({ lastSnapshotId: s.id, lastSnapshotAt: s.createdAt });
    } catch (err) {
      logger.warn({ err }, 'Handover: periodic snapshot failed — will retry');
    } finally {
      snapshotting = false;
    }
  };

  const hb = setInterval(() => { void beat(); }, HEARTBEAT_MS);
  const snap = setInterval(() => { void takeSnapshot(); }, config.handover.snapshotMs);
  hb.unref();
  snap.unref();
  logger.info({ me, epoch: acquiredLease.epoch }, 'Handover: this side is running');
  void takeSnapshot(); // first snapshot right away, so the other side can take over even if we die early

  let finalized = false;
  return {
    holder: me,
    async finalize(): Promise<void> {
      if (finalized) return;
      finalized = true;
      stopped = true;
      clearInterval(hb);
      clearInterval(snap);
      try {
        while (snapshotting) await sleep(200);
        const s = await uploadSnapshot(r2, me);
        const ok = await release(r2, me, { lastSnapshotId: s.id, lastSnapshotAt: s.createdAt });
        logger.info({ me, snapshot: s.id, released: ok }, 'Handover: final snapshot uploaded and lease released');
      } catch (err) {
        // The lease stays; the other side takes over after the heartbeat goes stale, from the last periodic snapshot.
        logger.error({ err }, 'Handover: final snapshot/release failed — the other side will take over from the last periodic snapshot');
      }
    },
  };
}
