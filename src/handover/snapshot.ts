/**
 * Whole-database data snapshots for the Dokploy ⇄ second-machine handover.
 *
 * Data only (no table definitions): each side builds its own schema with `prisma migrate deploy`, so a
 * Postgres 18 laptop and a Postgres 16 server can exchange snapshots without dump-format trouble.
 * Rows travel as JSON (`json_agg` out, `jsonb_populate_recordset` in), tables in foreign-key order.
 */
import { gzipSync, gunzipSync } from 'node:zlib';
import { randomUUID } from 'node:crypto';
import { prisma } from '@/db/prisma.js';
import { createLogger } from '@/lib/logger.js';

const logger = createLogger('handover-snapshot');

const SNAPSHOT_ID_KEY = 'handover.snapshotId';
const FORMAT = 1;

export class SnapshotIncompatible extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotIncompatible';
  }
}

const quote = (name: string): string => `"${name.replace(/"/g, '""')}"`;

async function listTables(): Promise<string[]> {
  const rows = await prisma.$queryRawUnsafe<Array<{ table_name: string }>>(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name <> '_prisma_migrations' ORDER BY table_name`,
  );
  const names = rows.map((r) => r.table_name);
  const fks = await prisma.$queryRawUnsafe<Array<{ child: string; parent: string }>>(
    `SELECT c.relname AS child, p.relname AS parent
     FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_class p ON p.oid = k.confrelid
     WHERE k.contype = 'f' AND c.relnamespace = 'public'::regnamespace`,
  );
  // Parents before children.
  const deps = new Map<string, Set<string>>(names.map((n) => [n, new Set<string>()]));
  for (const { child, parent } of fks) if (child !== parent && deps.has(child) && deps.has(parent)) deps.get(child)!.add(parent);
  const ordered: string[] = [];
  const remaining = new Set(names);
  while (remaining.size > 0) {
    const ready = [...remaining].filter((n) => [...(deps.get(n) ?? [])].every((d) => !remaining.has(d)));
    if (ready.length === 0) throw new Error(`Foreign-key cycle among tables: ${[...remaining].join(', ')}`);
    for (const n of ready.sort()) {
      ordered.push(n);
      remaining.delete(n);
    }
  }
  return ordered;
}

async function appliedMigrations(): Promise<string[]> {
  const rows = await prisma.$queryRawUnsafe<Array<{ migration_name: string }>>(
    `SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL ORDER BY migration_name`,
  );
  return rows.map((r) => r.migration_name);
}

export async function getLocalSnapshotId(): Promise<string | null> {
  const row = await prisma.watcherState.findUnique({ where: { key: SNAPSHOT_ID_KEY } });
  return row?.value ?? null;
}

export interface BuiltSnapshot {
  id: string;
  createdAt: string;
  bytes: Buffer;
  rows: number;
}

/** Stamps the database with a fresh snapshot id (so a restore elsewhere carries it), then exports everything. */
export async function buildSnapshot(holder: string): Promise<BuiltSnapshot> {
  const id = `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
  await prisma.watcherState.upsert({ where: { key: SNAPSHOT_ID_KEY }, create: { key: SNAPSHOT_ID_KEY, value: id }, update: { value: id } });

  const createdAt = new Date().toISOString();
  const tables = await listTables();
  const migrations = await appliedMigrations();
  let rows = 0;
  const parts: string[] = [];
  for (const table of tables) {
    const res = await prisma.$queryRawUnsafe<Array<{ j: string; n: bigint }>>(
      `SELECT COALESCE(json_agg(t), '[]'::json)::text AS j, COUNT(*) AS n FROM ${quote(table)} t`,
    );
    rows += Number(res[0]?.n ?? 0);
    parts.push(`${JSON.stringify(table)}:${res[0]?.j ?? '[]'}`);
  }
  const json = `{"format":${FORMAT},"id":${JSON.stringify(id)},"createdAt":${JSON.stringify(createdAt)},"holder":${JSON.stringify(holder)},"migrations":${JSON.stringify(migrations)},"tables":{${parts.join(',')}}}`;
  const bytes = gzipSync(Buffer.from(json, 'utf8'));
  logger.info({ id, tables: tables.length, rows, bytes: bytes.length }, 'Snapshot built');
  return { id, createdAt, bytes, rows };
}

/** Replaces this database's contents with the snapshot. Refuses a snapshot from a newer schema than this code knows. */
export async function restoreSnapshot(bytes: Buffer): Promise<{ id: string; rows: number }> {
  const snap = JSON.parse(gunzipSync(bytes).toString('utf8')) as {
    format: number; id: string; migrations: string[]; tables: Record<string, Array<Record<string, unknown>>>;
  };
  if (snap.format !== FORMAT) throw new SnapshotIncompatible(`Unknown snapshot format ${snap.format}`);
  const local = new Set(await appliedMigrations());
  const unknown = snap.migrations.filter((m) => !local.has(m));
  if (unknown.length > 0) {
    throw new SnapshotIncompatible(`Snapshot comes from a newer schema (${unknown.join(', ')}) — update this side's code first`);
  }

  const tables = await listTables();
  let rows = 0;
  await prisma.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe(`TRUNCATE ${tables.map(quote).join(', ')} RESTART IDENTITY CASCADE`);
      for (const table of tables) {
        const data = snap.tables[table];
        if (!data || data.length === 0) continue;
        await tx.$executeRawUnsafe(`INSERT INTO ${quote(table)} SELECT * FROM jsonb_populate_recordset(null::${quote(table)}, $1::jsonb)`, JSON.stringify(data));
        rows += data.length;
      }
    },
    { timeout: 120_000, maxWait: 30_000 },
  );
  const skipped = Object.keys(snap.tables).filter((t) => !tables.includes(t));
  if (skipped.length > 0) logger.warn({ skipped }, 'Snapshot had tables this side does not have — skipped');
  logger.info({ id: snap.id, rows }, 'Snapshot restored');
  return { id: snap.id, rows };
}
