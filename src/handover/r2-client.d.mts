export class R2PreconditionFailed extends Error {}
export interface R2 {
  get(key: string): Promise<{ body: Buffer; etag: string } | null>;
  put(key: string, body: Uint8Array | string, opts?: { ifMatch?: string; ifNoneMatch?: string; contentType?: string }): Promise<{ etag: string }>;
  delete(key: string): Promise<void>;
  list(prefix: string): Promise<string[]>;
}
export function createR2(cfg: { accountId?: string; accessKeyId: string; secretAccessKey: string; bucket: string; endpoint?: string; timeoutMs?: number }): R2;
export function signRequest(p: Record<string, unknown>): { signature: string; headers: Record<string, string> };
