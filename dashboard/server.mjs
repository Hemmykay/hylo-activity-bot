// @ts-check
/**
 * Local control panel for the Dokploy ⇄ Mac handover. Plain node, no dependencies:
 *   node dashboard/server.mjs        → http://127.0.0.1:4747
 *
 * It never touches the bot's data itself. It writes a request into the shared lease in R2 ("mac should run next"
 * or "dokploy should run next"); the running bot sees it, stops, uploads a final snapshot and releases; the
 * other side then starts from that snapshot. The dashboard's only other job is starting the local container.
 * Reads R2 credentials from .env.local (same file the local container uses).
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { createR2 } from '../src/handover/r2-client.mjs';
import { readLease, requestHandover, isStale } from '../src/handover/lease.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env['DASHBOARD_PORT'] ?? 4747);
const LOCAL_SIDE = 'mac';
const PRIMARY_SIDE = 'dokploy';
const DRY_DOCKER = process.env['DASHBOARD_DRY_DOCKER'] === '1'; // tests: don't touch docker

function loadEnvFile(file) {
  /** @type {Record<string,string>} */
  const out = {};
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    out[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return out;
}
const env = { ...loadEnvFile(path.join(ROOT, process.env['DASHBOARD_ENV_FILE'] ?? '.env.local')), ...process.env };
const STALE_MS = Number(env['HANDOVER_STALE_MINUTES'] ?? 5) * 60_000;

function r2() {
  const missing = ['R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET'].filter((k) => !env[k]);
  if (!env['R2_ACCOUNT_ID'] && !env['R2_ENDPOINT']) missing.push('R2_ACCOUNT_ID');
  if (missing.length) throw new Error(`Missing in .env.local: ${missing.join(', ')}`);
  return createR2({ accessKeyId: env['R2_ACCESS_KEY_ID'], secretAccessKey: env['R2_SECRET_ACCESS_KEY'], bucket: env['R2_BUCKET'], ...(env['R2_ACCOUNT_ID'] ? { accountId: env['R2_ACCOUNT_ID'] } : {}), ...(env['R2_ENDPOINT'] ? { endpoint: env['R2_ENDPOINT'] } : {}) });
}

/** @param {string[]} args @returns {Promise<{ok:boolean, out:string}>} */
function docker(args) {
  if (DRY_DOCKER) return Promise.resolve({ ok: true, out: `(dry) docker ${args.join(' ')}` });
  return new Promise((resolve) => {
    execFile('docker', ['compose', '-f', 'docker-compose.local.yml', '--env-file', '.env.local', ...args], { cwd: ROOT, timeout: 600_000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: `${stdout}${stderr}`.trim().slice(-1500) });
    });
  });
}

async function localContainerState() {
  if (DRY_DOCKER) return 'unknown (dry run)';
  const r = await docker(['ps', '--format', '{{.State}}']);
  if (!r.ok) return 'docker not reachable';
  return r.out.split('\n').map((l) => l.trim()).filter(Boolean)[0] ?? 'not running';
}

async function status() {
  const { lease } = await readLease(r2());
  const now = Date.now();
  let mode = 'unknown';
  let headline = 'No bot has registered yet — enable handover on Dokploy first.';
  if (lease) {
    const stale = lease.state === 'running' && isStale(lease, STALE_MS);
    if (lease.state === 'running' && !stale) {
      mode = lease.holder ?? 'unknown';
      headline = lease.nextHolder ? `${lease.holder} is running — handing over to ${lease.nextHolder}…` : `${lease.holder} is running the bot`;
    } else if (stale) {
      mode = 'stale';
      headline = `${lease.holder} stopped answering ${Math.round((now - Date.parse(lease.heartbeatAt)) / 1000)}s ago — the other side will take over automatically`;
    } else {
      mode = 'switching';
      headline = lease.nextHolder ? `Released — waiting for ${lease.nextHolder} to start` : 'Released — waiting for a side to start';
    }
  }
  return { mode, headline, lease, localContainer: await localContainerState(), now };
}

/** @param {http.ServerResponse} res @param {number} code @param {unknown} body */
function send(res, code, body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(code, { 'content-type': typeof body === 'string' ? 'text/html; charset=utf-8' : 'application/json', 'cache-control': 'no-store' });
  res.end(text);
}

const server = http.createServer(async (req, res) => {
  try {
    // Local only, and POSTs must come from this page itself (blocks other sites and DNS-rebinding tricks).
    const host = (req.headers.host ?? '').split(':')[0];
    if (host !== '127.0.0.1' && host !== 'localhost') return send(res, 403, { error: 'local only' });
    const url = new URL(req.url ?? '/', 'http://x');
    if (req.method === 'GET' && url.pathname === '/') return send(res, 200, PAGE);
    if (req.method === 'GET' && url.pathname === '/api/status') return send(res, 200, await status());
    if (req.method === 'POST') {
      if (req.headers['x-dashboard'] !== '1') return send(res, 403, { error: 'bad request origin' });
      if (url.pathname === '/api/go-local') {
        const s = await status();
        // Slow work first, while the current side keeps running: build the image. Only then ask it to hand over,
        // so the time with no bot running is just a container start, not a build.
        const built = await docker(['build']);
        if (!built.ok) return send(res, 500, { ok: false, message: `Build failed — nothing was changed, the current side is still running:\n${built.out}`, before: s.mode });
        await requestHandover(r2(), LOCAL_SIDE);
        const up = await docker(['up', '-d']); // the local bot waits at its gate until the other side has released
        return send(res, up.ok ? 200 : 500, { ok: up.ok, message: up.ok ? 'Image built. Handing over now — the other side stops, uploads its data, and this Mac takes over within a minute.' : `Could not start the local container:\n${up.out}`, before: s.mode });
      }
      if (url.pathname === '/api/hand-back') {
        await requestHandover(r2(), PRIMARY_SIDE);
        return send(res, 200, { ok: true, message: 'Asked the local bot to hand back. It uploads its data, stops, and Dokploy resumes.' });
      }
      if (url.pathname === '/api/cleanup-local') {
        const d = await docker(['down']);
        return send(res, d.ok ? 200 : 500, { ok: d.ok, message: d.ok ? 'Local container removed.' : d.out });
      }
    }
    send(res, 404, { error: 'not found' });
  } catch (err) {
    send(res, 500, { error: String(err instanceof Error ? err.message : err) });
  }
});

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Bot Handover</title><style>
:root{--bg:#f6f6f4;--fg:#1d1d1b;--card:#fff;--line:#dcdcd6;--mut:#6b6b64;--ok:#1a7f4b;--warn:#b26a00;--bad:#b3261e;--btn:#1d1d1b;--btnfg:#fff}
@media(prefers-color-scheme:dark){:root{--bg:#141413;--fg:#ececE8;--card:#1d1d1b;--line:#33332f;--mut:#9a9a92;--ok:#4cc38a;--warn:#e0a040;--bad:#f2766d;--btn:#ececE8;--btnfg:#141413}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,sans-serif;display:flex;justify-content:center;padding:24px 16px}
main{width:100%;max-width:560px}h1{font-size:18px;margin:0 0 16px}.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:18px;margin-bottom:14px}
.big{font-size:20px;font-weight:600;margin:0 0 4px}.mut{color:var(--mut);font-size:13px}.dot{display:inline-block;width:10px;height:10px;border-radius:50%;margin-right:8px;background:var(--mut)}
.row{display:flex;gap:10px;flex-wrap:wrap}button{flex:1;min-width:200px;border:0;border-radius:8px;padding:12px 14px;font:inherit;font-weight:600;background:var(--btn);color:var(--btnfg);cursor:pointer}
button:disabled{opacity:.4;cursor:not-allowed}button.alt{background:transparent;color:var(--fg);border:1px solid var(--line)}dl{display:grid;grid-template-columns:auto 1fr;gap:4px 14px;margin:10px 0 0;font-size:13px}dt{color:var(--mut)}dd{margin:0}
pre{white-space:pre-wrap;font-size:12px;color:var(--mut);margin:8px 0 0}</style></head><body><main>
<h1>Bot handover</h1>
<div class="card"><p class="big"><span class="dot" id="dot"></span><span id="head">Loading…</span></p><div class="mut" id="sub"></div>
<dl id="facts"></dl></div>
<div class="card"><div class="row"><button id="go">Run on this Mac</button><button id="back" class="alt">Hand back to Dokploy</button></div>
<p class="mut" id="hint" style="margin:10px 0 0"></p><pre id="msg"></pre></div>
</main><script>
const $=id=>document.getElementById(id);let busy=false;
function ago(t){if(!t)return'—';const s=Math.round((Date.now()-Date.parse(t))/1000);return s<90?s+'s ago':Math.round(s/60)+' min ago'}
async function refresh(){try{const s=await (await fetch('/api/status')).json();if(s.error)throw new Error(s.error);
 const l=s.lease;$('head').textContent=s.headline;$('dot').style.background=s.mode==='mac'||s.mode==='dokploy'?'var(--ok)':s.mode==='stale'?'var(--bad)':'var(--warn)';
 $('facts').innerHTML=l?'<dt>Holder</dt><dd>'+(l.holder||'none')+'</dd><dt>Heartbeat</dt><dd>'+ago(l.heartbeatAt)+'</dd><dt>Last data snapshot</dt><dd>'+ago(l.lastSnapshotAt)+'</dd><dt>Local container</dt><dd>'+s.localContainer+'</dd>':'';
 const onMac=s.mode==='mac',onDok=s.mode==='dokploy';$('go').disabled=busy||onMac||s.mode==='unknown';$('back').disabled=busy||!onMac;
 $('hint').textContent=onMac?'Before closing your laptop: press “Hand back to Dokploy” and wait for it to say Dokploy is running.':onDok?'Dokploy is covering. Press “Run on this Mac” when you want it local.':'';
 }catch(e){$('head').textContent='Cannot read status';$('sub').textContent=String(e.message||e)}}
async function act(path){busy=true;$('go').disabled=$('back').disabled=true;$('msg').textContent='Working…';
 try{const r=await fetch(path,{method:'POST',headers:{'x-dashboard':'1'}});const j=await r.json();$('msg').textContent=j.message||j.error||''}catch(e){$('msg').textContent=String(e)}busy=false;refresh()}
$('go').onclick=()=>act('/api/go-local');$('back').onclick=()=>act('/api/hand-back');refresh();setInterval(refresh,3000);
</script></body></html>`;

server.listen(PORT, '127.0.0.1', () => console.log(`Handover dashboard: http://127.0.0.1:${PORT}`));
