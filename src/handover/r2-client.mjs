// @ts-check
/**
 * Minimal S3-compatible client for Cloudflare R2 (AWS Signature V4, no dependencies).
 *
 * Plain .mjs on purpose: the bot (via tsx) and the local dashboard (plain node) share it.
 * Only what the handover needs: get / put (with If-Match / If-None-Match) / delete / list.
 */
import { createHash, createHmac } from 'node:crypto';

export class R2PreconditionFailed extends Error {
  constructor(key) {
    super(`R2 precondition failed for ${key}`);
    this.name = 'R2PreconditionFailed';
  }
}

const sha256Hex = (data) => createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => createHmac('sha256', key).update(data).digest();
const encodeSegment = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/**
 * Produces the headers (incl. Authorization) for one request. Exported so the signer can be
 * checked against AWS's published test vectors.
 * @param {{method:string, host:string, path:string, query?:Record<string,string>, body?:Uint8Array|string, accessKeyId:string, secretAccessKey:string, region:string, service:string, now?:Date, omitContentHashHeader?:boolean}} p
 */
export function signRequest(p) {
  const now = p.now ?? new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256Hex(p.body ?? '');
  const canonicalUri = p.path.split('/').map(encodeSegment).join('/') || '/';
  const query = Object.entries(p.query ?? {})
    .map(([k, v]) => [encodeSegment(k), encodeSegment(v)])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  /** @type {Record<string,string>} */
  const headers = { host: p.host, 'x-amz-date': amzDate };
  if (!p.omitContentHashHeader) headers['x-amz-content-sha256'] = payloadHash; // AWS's own test vectors predate this header
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((n) => `${n}:${headers[n]}\n`).join('');
  const signedHeaders = names.join(';');
  const canonicalRequest = [p.method, canonicalUri, query, canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${dateStamp}/${p.region}/${p.service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const kDate = hmac(`AWS4${p.secretAccessKey}`, dateStamp);
  const kSigning = hmac(hmac(hmac(kDate, p.region), p.service), 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  return {
    signature,
    headers: {
      ...(p.omitContentHashHeader ? {} : { 'x-amz-content-sha256': payloadHash }),
      'x-amz-date': amzDate,
      Authorization: `AWS4-HMAC-SHA256 Credential=${p.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    },
  };
}

/**
 * @param {{accountId?:string, accessKeyId:string, secretAccessKey:string, bucket:string, endpoint?:string, timeoutMs?:number}} cfg
 *   `endpoint` overrides https://<accountId>.r2.cloudflarestorage.com (used by tests).
 */
export function createR2(cfg) {
  const endpoint = (cfg.endpoint ?? `https://${cfg.accountId}.r2.cloudflarestorage.com`).replace(/\/$/, '');
  const url = new URL(endpoint);
  const timeoutMs = cfg.timeoutMs ?? 20_000;

  /** @param {string} method @param {string} key @param {{body?:Uint8Array|string, query?:Record<string,string>, headers?:Record<string,string>}} [o] */
  async function call(method, key, o = {}) {
    const path = `${url.pathname.replace(/\/$/, '')}/${cfg.bucket}${key ? `/${key}` : ''}`;
    const { headers } = signRequest({
      method, host: url.host, path, ...(o.query ? { query: o.query } : {}), ...(o.body !== undefined ? { body: o.body } : {}),
      accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey, region: 'auto', service: 's3',
    });
    const qs = o.query ? `?${new URLSearchParams(o.query).toString().replace(/\+/g, '%20')}` : '';
    const res = await fetch(`${url.origin}${path.split('/').map(encodeSegment).join('/')}${qs}`, {
      method,
      // identity: R2 hands out *weak* ETags for compressed responses, and a weak ETag can never satisfy If-Match —
      // which would silently break every compare-and-swap write.
      headers: { ...headers, 'accept-encoding': 'identity', ...(o.headers ?? {}) },
      ...(o.body !== undefined ? { body: o.body } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res;
  }

  return {
    /** @returns {Promise<{body:Buffer, etag:string}|null>} null when the key does not exist */
    async get(key) {
      const res = await call('GET', key);
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`R2 GET ${key} failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
      return { body: Buffer.from(await res.arrayBuffer()), etag: res.headers.get('etag') ?? '' };
    },
    /**
     * Conditional PUT: `ifMatch` = overwrite only that exact version; `ifNoneMatch:'*'` = create only.
     * @returns {Promise<{etag:string}>} @throws {R2PreconditionFailed}
     */
    async put(key, body, opts = {}) {
      /** @type {Record<string,string>} */
      const headers = { 'content-type': opts.contentType ?? 'application/octet-stream' };
      if (opts.ifMatch) headers['if-match'] = opts.ifMatch;
      if (opts.ifNoneMatch) headers['if-none-match'] = opts.ifNoneMatch;
      const res = await call('PUT', key, { body, headers });
      if (res.status === 412) throw new R2PreconditionFailed(key);
      if (!res.ok) throw new Error(`R2 PUT ${key} failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
      return { etag: res.headers.get('etag') ?? '' };
    },
    async delete(key) {
      const res = await call('DELETE', key);
      if (!res.ok && res.status !== 404) throw new Error(`R2 DELETE ${key} failed: HTTP ${res.status}`);
    },
    /** @returns {Promise<string[]>} keys under the prefix (first 1000) */
    async list(prefix) {
      const res = await call('GET', '', { query: { 'list-type': '2', prefix } });
      if (!res.ok) throw new Error(`R2 LIST ${prefix} failed: HTTP ${res.status}`);
      const xml = await res.text();
      return [...xml.matchAll(/<Key>([^<]+)<\/Key>/g)].map((m) => (m[1] ?? '').replace(/&amp;/g, '&'));
    },
  };
}
