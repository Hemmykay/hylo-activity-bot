import type { R2 } from './r2-client.mjs';
export const LEASE_KEY: string;
export interface Lease {
  holder: string | null; nextHolder: string | null; state: 'running' | 'released'; heartbeatAt: string; acquiredAt: string | null;
  releasedAt: string | null; lastSnapshotId: string | null; lastSnapshotAt: string | null; epoch: number;
}
export function readLease(r2: R2): Promise<{ lease: Lease | null; etag: string | null }>;
export function isStale(lease: Lease, staleMs: number): boolean;
export function tryAcquire(r2: R2, me: string, o: { staleMs: number; requestTtlMs: number }): Promise<{ ok: true; lease: Lease; takeover: string | null } | { ok: false; reason: string; lease: Lease }>;
export function heartbeat(r2: R2, me: string, patch?: { lastSnapshotId?: string; lastSnapshotAt?: string }): Promise<{ lost: true; lease: Lease | null } | { lost: false; yieldTo: string | null; lease: Lease }>;
export function release(r2: R2, me: string, patch?: { lastSnapshotId?: string; lastSnapshotAt?: string }): Promise<boolean>;
export function requestHandover(r2: R2, to: string): Promise<Lease>;
export function writeStandby(r2: R2, me: string): Promise<void>;
export function readStandby(r2: R2, who: string): Promise<{ ageMs: number } | null>;
