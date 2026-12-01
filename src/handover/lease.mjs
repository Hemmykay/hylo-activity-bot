// @ts-check
/**
 * The "who is running" marker. One small JSON object in R2 (`handover/lease.json`), changed only with
 * compare-and-swap writes (If-Match / If-None-Match), so two sides can never both believe they hold it.
 *
 *   holder        who is running now ('dokploy' | 'mac'), null once released
 *   nextHolder    who has been asked to run next (set by the dashboard); the holder yields when it sees it
 *   state         'running' | 'released'
 *   heartbeatAt   refreshed every minute by the holder; a stale heartbeat means the holder is gone
 *   lastSnapshotId / lastSnapshotAt   newest data snapshot in R2
 *
 * Shared by the bot (through tsx) and the dashboard (plain node), hence plain .mjs.
 */
import { R2PreconditionFailed } from './r2-client.mjs';

export const LEASE_KEY = 'handover/lease.json';

/**
 * @typedef {{holder:string|null, nextHolder:string|null, state:'running'|'released', heartbeatAt:string, acquiredAt:string|null,
 *   releasedAt:string|null, lastSnapshotId:string|null, lastSnapshotAt:string|null, epoch:number}} Lease
 * @typedef {{get:Function, put:Function, delete:Function, list:Function}} R2
 */

const iso = () => new Date().toISOString();

/** @param {R2} r2 @returns {Promise<{lease:Lease|null, etag:string|null}>} */
export async function readLease(r2) {
  const obj = await r2.get(LEASE_KEY);
  if (!obj) return { lease: null, etag: null };
  return { lease: JSON.parse(obj.body.toString('utf8')), etag: obj.etag };
}

/** @param {R2} r2 @param {Lease} lease @param {string|null} etag */
async function writeLease(r2, lease, etag) {
  const body = JSON.stringify(lease);
  return r2.put(LEASE_KEY, body, { contentType: 'application/octet-stream', ...(etag ? { ifMatch: etag } : { ifNoneMatch: '*' }) });
}

/** @param {Lease} lease @param {number} staleMs */
export function isStale(lease, staleMs) {
  return Date.now() - Date.parse(lease.heartbeatAt) > staleMs;
}

/**
 * Try to become the holder.
 * Allowed when: no lease exists; the lease is released and not reserved for someone else (a reservation
 * lapses after `requestTtlMs`); we already hold it (restart of the same side); or the holder's heartbeat is stale.
 * @param {R2} r2 @param {string} me @param {{staleMs:number, requestTtlMs:number}} o
 * @returns {Promise<{ok:true, lease:Lease, takeover:string|null}|{ok:false, reason:string, lease:Lease}>}
 */
export async function tryAcquire(r2, me, o) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const { lease: cur, etag } = await readLease(r2);
    /** @type {string|null} */
    let takeover = null;
    if (cur) {
      if (cur.state === 'running' && cur.holder !== me) {
        if (!isStale(cur, o.staleMs)) return { ok: false, reason: `${cur.holder} is running`, lease: cur };
        takeover = cur.holder; // holder vanished without releasing
      } else if (cur.state === 'released' && cur.nextHolder && cur.nextHolder !== me) {
        const waited = Date.now() - Date.parse(cur.releasedAt ?? cur.heartbeatAt);
        if (waited < o.requestTtlMs) return { ok: false, reason: `reserved for ${cur.nextHolder}`, lease: cur };
        takeover = `unclaimed reservation for ${cur.nextHolder}`;
      }
    }
    /** @type {Lease} */
    const next = {
      holder: me, nextHolder: null, state: 'running', heartbeatAt: iso(), acquiredAt: iso(), releasedAt: null,
      lastSnapshotId: cur?.lastSnapshotId ?? null, lastSnapshotAt: cur?.lastSnapshotAt ?? null, epoch: (cur?.epoch ?? 0) + 1,
    };
    try {
      await writeLease(r2, next, etag);
      return { ok: true, lease: next, takeover };
    } catch (e) {
      if (!(e instanceof R2PreconditionFailed)) throw e; // someone else changed it — re-read and decide again
    }
  }
  throw new Error('Could not settle the lease after 5 attempts');
}

/**
 * Holder's periodic refresh. Returns {lost:true} if someone else holds the lease now (we must stop and NOT snapshot),
 * and `yieldTo` when another side has asked to take over.
 * @param {R2} r2 @param {string} me @param {{lastSnapshotId?:string, lastSnapshotAt?:string}} [patch]
 * @returns {Promise<{lost:true, lease:Lease|null}|{lost:false, yieldTo:string|null, lease:Lease}>}
 */
export async function heartbeat(r2, me, patch = {}) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const { lease: cur, etag } = await readLease(r2);
    if (!cur || cur.state !== 'running' || cur.holder !== me) return { lost: true, lease: cur };
    const next = { ...cur, heartbeatAt: iso(), ...(patch.lastSnapshotId ? { lastSnapshotId: patch.lastSnapshotId } : {}), ...(patch.lastSnapshotAt ? { lastSnapshotAt: patch.lastSnapshotAt } : {}) };
    try {
      await writeLease(r2, next, etag);
      const yieldTo = cur.nextHolder && cur.nextHolder !== me ? cur.nextHolder : null;
      return { lost: false, yieldTo, lease: next };
    } catch (e) {
      if (!(e instanceof R2PreconditionFailed)) throw e; // e.g. the dashboard just set nextHolder — retry on the fresh copy
    }
  }
  throw new Error('Could not refresh the lease after 5 attempts');
}

/**
 * Give the lease up (after the final snapshot). Keeps any reservation (`nextHolder`) so the next side is the one that takes it.
 * @param {R2} r2 @param {string} me @param {{lastSnapshotId?:string, lastSnapshotAt?:string}} [patch]
 */
export async function release(r2, me, patch = {}) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const { lease: cur, etag } = await readLease(r2);
    if (!cur || cur.holder !== me) return false; // not ours any more — nothing to release
    /** @type {Lease} */
    const next = {
      ...cur, state: 'released', holder: null, releasedAt: iso(), heartbeatAt: iso(),
      ...(patch.lastSnapshotId ? { lastSnapshotId: patch.lastSnapshotId } : {}), ...(patch.lastSnapshotAt ? { lastSnapshotAt: patch.lastSnapshotAt } : {}),
    };
    try {
      await writeLease(r2, next, etag);
      return true;
    } catch (e) {
      if (!(e instanceof R2PreconditionFailed)) throw e;
    }
  }
  throw new Error('Could not release the lease after 5 attempts');
}

/**
 * Dashboard: ask `to` to run next. A running holder yields on its next heartbeat; a released lease is simply reserved.
 * @param {R2} r2 @param {string} to
 * @returns {Promise<Lease>}
 */
export async function requestHandover(r2, to) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const { lease: cur, etag } = await readLease(r2);
    if (!cur) throw new Error('No lease exists yet — start the bot on Dokploy with handover enabled first');
    if (cur.state === 'running' && cur.holder === to) {
      if (!cur.nextHolder) return cur; // already there
      try { // already there, but a request for someone else is pending — cancel it
        const cleared = { ...cur, nextHolder: null };
        await writeLease(r2, cleared, etag);
        return cleared;
      } catch (e) {
        if (!(e instanceof R2PreconditionFailed)) throw e;
        continue;
      }
    }
    /** @type {Lease} */
    const next = { ...cur, nextHolder: to, ...(cur.state === 'released' ? { releasedAt: iso() } : {}) };
    try {
      await writeLease(r2, next, etag);
      return next;
    } catch (e) {
      if (!(e instanceof R2PreconditionFailed)) throw e;
    }
  }
  throw new Error('Could not write the handover request after 5 attempts');
}

/**
 * "I am up and waiting for my turn" marker. A side that is standing by at its gate refreshes this every poll, so the
 * dashboard can start the other side first and only ask for the handover once that side is really there.
 * @param {R2} r2 @param {string} me
 */
export async function writeStandby(r2, me) {
  await r2.put(`handover/standby/${me}.json`, JSON.stringify({ side: me, at: iso() }), { contentType: 'application/octet-stream' });
}

/** @param {R2} r2 @param {string} who @returns {Promise<{ageMs:number}|null>} */
export async function readStandby(r2, who) {
  const obj = await r2.get(`handover/standby/${who}.json`);
  if (!obj) return null;
  return { ageMs: Date.now() - Date.parse(JSON.parse(obj.body.toString('utf8')).at) };
}
