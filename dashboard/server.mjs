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
import { readLease, requestHandover, isStale, readStandby } from '../src/handover/lease.mjs';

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


// ── Dokploy API (optional): start/stop the Dokploy stack so it uses no compute while the Mac runs the bot ──────────
const DOKPLOY_URL = (env['DOKPLOY_URL'] ?? '').replace(/\/+$/, '');
const DOKPLOY_KEY = env['DOKPLOY_API_KEY'] ?? '';
const dokployConfigured = Boolean(DOKPLOY_URL && DOKPLOY_KEY);
/** @type {string|null} */
let composeIdCache = env['DOKPLOY_COMPOSE_ID'] || null;

/** @param {'GET'|'POST'} method @param {string} endpoint @param {Record<string,unknown>} [payload] */
async function dokploy(method, endpoint, payload, timeoutMs = 30_000) {
  const url = new URL(`${DOKPLOY_URL}/api/${endpoint}`);
  if (method === 'GET' && payload) for (const [k, v] of Object.entries(payload)) url.searchParams.set(k, String(v));
  const res = await fetch(url, {
    method,
    headers: { 'x-api-key': DOKPLOY_KEY, accept: 'application/json', ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) },
    ...(method === 'POST' ? { body: JSON.stringify(payload ?? {}) } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Dokploy ${endpoint} → HTTP ${res.status} ${text.slice(0, 200)}`);
  try { return JSON.parse(text); } catch { return text; }
}

/** The compose service to control: DOKPLOY_COMPOSE_ID, or the only compose whose name mentions "hylo". */
async function composeId() {
  if (composeIdCache) return composeIdCache;
  const projects = await dokploy('GET', 'project.all');
  /** @type {Array<{composeId:string,name:string,appName?:string}>} */
  const all = (Array.isArray(projects) ? projects : []).flatMap((p) => [
    ...(p.compose ?? p.composes ?? []),
    ...(p.environments ?? []).flatMap((e) => e.compose ?? e.composes ?? []),
  ]);
  const hits = all.filter((c) => /hylo/i.test(`${c.name} ${c.appName ?? ''}`));
  if (hits.length !== 1) throw new Error(`Set DOKPLOY_COMPOSE_ID in .env.local — found ${hits.length} compose services matching "hylo" (${all.map((c) => c.name).join(', ') || 'none'})`);
  composeIdCache = hits[0].composeId;
  return composeIdCache;
}

/** 'running' | 'stopped' | 'error' | 'unknown' */
async function dokployState() {
  if (!dokployConfigured) return 'not configured';
  try {
    const c = await dokploy('GET', 'compose.one', { composeId: await composeId() });
    const st = String(c.composeStatus ?? '').toLowerCase();
    return st === 'done' || st === 'running' ? 'running' : st === 'idle' ? 'stopped' : st || 'unknown';
  } catch (err) {
    return `unreachable (${String(err instanceof Error ? err.message : err).slice(0, 80)})`;
  }
}


/** Start/stop the stack. Dokploy answers only after docker finishes (a stop waits out the bot's 90 s grace), so give it
 *  minutes, and if the call still times out judge by the stack's real state instead of failing. */
async function dokployPower(action /* 'start'|'stop' */) {
  const want = action === 'stop' ? 'stopped' : 'running';
  try {
    await dokploy('POST', `compose.${action}`, { composeId: await composeId() }, 240_000);
  } catch (err) {
    if (!/timeout|aborted/i.test(String(err))) throw err;
  }
  for (let i = 0; i < 40; i++) {
    if ((await dokployState()) === want) return;
    await new Promise((r) => setTimeout(r, 5000));
  }
  throw new Error(`Dokploy stack did not become ${want} within 5 minutes`);
}

// ── Jobs: a switch is several slow steps; the page shows them as they happen ───────────────────────────────────────
/** @type {{kind:string, steps:{label:string,state:string,note:string}[], done:boolean, error:string|null}|null} */
let job = null;

/** @param {string} kind @param {string[]} labels @param {(step:(i:number,state:string,note?:string)=>void)=>Promise<void>} run */
function startJob(kind, labels, run) {
  if (job && !job.done) throw new Error('A switch is already in progress');
  const j = { kind, steps: labels.map((label) => ({ label, state: 'todo', note: '' })), done: false, error: null };
  job = j;
  const step = (i, state, note = '') => { j.steps[i].state = state; j.steps[i].note = note; };
  run(step)
    .then(() => { j.done = true; })
    .catch((err) => {
      j.error = String(err instanceof Error ? err.message : err);
      const cur = j.steps.find((x) => x.state === 'doing');
      if (cur) cur.state = 'failed';
      j.done = true;
    });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** @param {()=>Promise<boolean>} cond @param {number} timeoutMs @param {string} what */
async function waitFor(cond, timeoutMs, what) {
  const t = Date.now();
  while (Date.now() - t < timeoutMs) {
    if (await cond().catch(() => false)) return;
    await sleep(Number(process.env['DASHBOARD_POLL_MS'] ?? 3000));
  }
  throw new Error(`Timed out waiting for ${what}`);
}
const holderIs = (who) => async () => {
  const { lease } = await readLease(r2());
  return Boolean(lease && lease.state === 'running' && lease.holder === who && !isStale(lease, STALE_MS));
};
const standbyIs = (who) => async () => {
  const s = await readStandby(r2(), who);
  return Boolean(s && s.ageMs < 45_000);
};

function goLocalJob() {
  startJob('go-local', [
    'Build the Mac image (Dokploy keeps running)',
    'Start the Mac bot, waiting its turn',
    'Wait until the Mac bot is ready',
    'Ask the Dokploy bot to hand over',
    'Wait until the Mac bot is running',
    dokployConfigured ? 'Stop the Dokploy stack (frees its compute)' : 'Stop the Dokploy stack (skipped — Dokploy API not configured)',
  ], async (step) => {
    step(0, 'doing'); const b = await docker(['build']); if (!b.ok) throw new Error(`Build failed — nothing was changed:\n${b.out}`); step(0, 'done');
    step(1, 'doing'); const u = await docker(['up', '-d']); if (!u.ok) throw new Error(`Could not start the local container:\n${u.out}`); step(1, 'done');
    step(2, 'doing'); await waitFor(standbyIs(LOCAL_SIDE), 180_000, 'the Mac bot to be ready'); step(2, 'done');
    step(3, 'doing'); await requestHandover(r2(), LOCAL_SIDE); step(3, 'done');
    step(4, 'doing'); await waitFor(holderIs(LOCAL_SIDE), 240_000, 'the Mac bot to take over'); step(4, 'done');
    if (!dokployConfigured) return step(5, 'done', 'left running as a standby');
    step(5, 'doing'); await dokployPower('stop'); step(5, 'done');
  });
}

function handBackJob() {
  startJob('hand-back', [
    dokployConfigured ? 'Start the Dokploy stack' : 'Start the Dokploy stack (skipped — Dokploy API not configured)',
    'Wait until the Dokploy bot is ready',
    'Ask the Mac bot to hand back',
    'Wait until the Dokploy bot is running',
    'Remove the Mac container',
  ], async (step) => {
    if (dokployConfigured) {
      step(0, 'doing');
      if ((await dokployState()) !== 'running') await dokployPower('start');
      step(0, 'done');
      step(1, 'doing'); await waitFor(standbyIs(PRIMARY_SIDE), 420_000, 'the Dokploy bot to be ready'); step(1, 'done');
    } else { step(0, 'done', 'assumed running'); step(1, 'done'); }
    step(2, 'doing'); await requestHandover(r2(), PRIMARY_SIDE); step(2, 'done');
    step(3, 'doing'); await waitFor(holderIs(PRIMARY_SIDE), 480_000, 'the Dokploy bot to take over'); step(3, 'done');
    step(4, 'doing'); const d = await docker(['down']); step(4, d.ok ? 'done' : 'failed', d.ok ? '' : d.out);
  });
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
  return { mode, headline, lease, localContainer: await localContainerState(), dokploy: await dokployState(), job, now };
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
        goLocalJob();
        return send(res, 200, { ok: true, message: 'Switching to this Mac — progress is shown below.' });
      }
      if (url.pathname === '/api/hand-back') {
        handBackJob();
        return send(res, 200, { ok: true, message: 'Handing back to Dokploy — progress is shown below.' });
      }
      if (url.pathname === '/api/stop-dokploy') {
        // Only while this Mac demonstrably holds the lease — never stop the side that is actually running the bot.
        if (!dokployConfigured) return send(res, 400, { error: 'Dokploy API is not configured in .env.local' });
        if (!(await holderIs(LOCAL_SIDE)())) return send(res, 409, { error: 'The Mac bot is not the running holder — not stopping Dokploy' });
        await dokployPower('stop');
        return send(res, 200, { ok: true, message: 'Dokploy stack stopped.' });
      }
      if (url.pathname === '/api/cleanup-local') {
        const d = await docker(['down']);
        return send(res, d.ok ? 200 : 500, { ok: d.ok, message: d.ok ? 'Local container removed.' : d.out });
      }
    }
    send(res, 404, { error: 'not found' });
  } catch (err) {
    send(res, /already in progress/.test(String(err)) ? 409 : 500, { error: String(err instanceof Error ? err.message : err) });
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
<div class="card"><div class="row"><button id="go">Run on this Mac</button><button id="back" class="alt">Hand back to Dokploy</button><button id="free" class="alt" style="display:none">Stop Dokploy stack</button></div>
<p class="mut" id="hint" style="margin:10px 0 0"></p><pre id="msg"></pre></div>
<div class="card" id="jobcard" style="display:none"><div class="big" id="jobtitle" style="font-size:15px"></div><ol id="steps" style="padding-left:20px;margin:8px 0 0"></ol><pre id="joberr" style="color:var(--bad)"></pre></div>
</main><script>
const $=id=>document.getElementById(id);let busy=false;
function ago(t){if(!t)return'—';const s=Math.round((Date.now()-Date.parse(t))/1000);return s<90?s+'s ago':Math.round(s/60)+' min ago'}
async function refresh(){try{const s=await (await fetch('/api/status')).json();if(s.error)throw new Error(s.error);
 const l=s.lease;$('head').textContent=s.headline;$('dot').style.background=s.mode==='mac'||s.mode==='dokploy'?'var(--ok)':s.mode==='stale'?'var(--bad)':'var(--warn)';
 $('facts').innerHTML=l?'<dt>Holder</dt><dd>'+(l.holder||'none')+'</dd><dt>Heartbeat</dt><dd>'+ago(l.heartbeatAt)+'</dd><dt>Last data snapshot</dt><dd>'+ago(l.lastSnapshotAt)+'</dd><dt>Mac container</dt><dd>'+s.localContainer+'</dd><dt>Dokploy stack</dt><dd>'+s.dokploy+'</dd>':'';
 const j=s.job;$('jobcard').style.display=j?'block':'none';if(j){$('jobtitle').textContent=(j.kind==='go-local'?'Switching to this Mac':'Handing back to Dokploy')+(j.done?(j.error?' — stopped':' — finished'):' …');$('steps').innerHTML=j.steps.map(x=>'<li style="color:'+(x.state==='done'?'var(--ok)':x.state==='doing'?'var(--fg)':x.state==='failed'?'var(--bad)':'var(--mut)')+'">'+(x.state==='doing'?'▶ ':x.state==='done'?'✓ ':x.state==='failed'?'✗ ':'')+x.label+(x.note?' — '+x.note:'')+'</li>').join('');$('joberr').textContent=j.error||''}
 busy=!!(j&&!j.done);
 const onMac=s.mode==='mac',onDok=s.mode==='dokploy';$('go').disabled=busy||onMac||s.mode==='unknown';$('back').disabled=busy||!(onMac||s.mode==='stale');$('free').style.display=(onMac&&s.dokploy==='running')?'block':'none';$('free').disabled=busy;
 $('hint').textContent=onMac?'Before closing your laptop: press “Hand back to Dokploy” and wait for it to say Dokploy is running.':onDok?'Dokploy is covering. Press “Run on this Mac” when you want it local.':'';
 }catch(e){$('head').textContent='Cannot read status';$('sub').textContent=String(e.message||e)}}
async function act(path){busy=true;$('go').disabled=$('back').disabled=true;$('msg').textContent='Working…';
 try{const r=await fetch(path,{method:'POST',headers:{'x-dashboard':'1'}});const j=await r.json();$('msg').textContent=j.message||j.error||''}catch(e){$('msg').textContent=String(e)}busy=false;refresh()}
$('free').onclick=()=>act('/api/stop-dokploy');$('go').onclick=()=>act('/api/go-local');$('back').onclick=()=>act('/api/hand-back');refresh();setInterval(refresh,2000);
</script></body></html>`;

server.listen(PORT, '127.0.0.1', () => console.log(`Handover dashboard: http://127.0.0.1:${PORT}`));
