# Deploying to Dokploy

The bot is a **worker**, not a web app: one Node process running the main
Discord client plus up to six ticker-bot clients, all outbound-only (Discord
gateway, Helius, api.hylo.so, Jupiter, X). It needs **no ports, no domain, no
TLS** — only its Postgres database.

Production runs the TypeScript source through **tsx without `--watch`** (the
same loader used in dev, minus the watcher). The `tsc`→`dist` path is
deliberately not used: tsc does not rewrite the `@/*` path aliases into the
emitted output and does not copy `src/services/onchain/idl/hylo_exchange.json`
into dist, so a built image would crash on boot.

**The one operational rule: never run two instances of the same Discord
token.** Two instances double-post every alert and fight over ticker
nicknames. Stop the old instance before (or immediately after) the dokploy
one goes live, and keep dokploy replicas at 1.

## What's in this repo for the deploy

| File | Purpose |
|---|---|
| `Dockerfile` | Production image: full deps, `prisma generate`, boots with `prisma migrate deploy` then `node --import tsx/esm src/index.ts` (no `--watch`) |
| `docker-compose.yml` | Dokploy "Compose" service: Postgres 16 + bot, shared volume, healthcheck, dependency ordering |
| `.dockerignore` | Keeps `.env`, git, tests, and build output out of the image |

## Steps to go live

### 1. Push the repo to git
```bash
# inside the project folder
git remote add origin git@github.com:<you>/hylo-asset-live-bot.git
git push -u origin main
```
`.env` is gitignored — secrets travel only via Dokploy's environment settings.

### 2. Create the stack in Dokploy
1. Dokploy → **Projects** → new project (e.g. "hylo").
2. Create a **Compose** service → point it at this repo/branch → Dokploy reads
   `docker-compose.yml` (bot + Postgres, one deploy).
3. In the service's **Environment** tab, add every variable from the local
   `.env` **except** `DATABASE_URL` and `NODE_ENV` (compose sets those), plus
   one new one:
   - `DB_PASSWORD` — this is a password you CREATE, not fetch: generate one on
     your Mac with `openssl rand -hex 24` and paste the output. You set it once
     here; compose uses it both to initialize the Postgres user and to build
     the bot's `DATABASE_URL` (`postgres://hylo:${DB_PASSWORD}@db:5432/hylo_support`).
   - To change/view it later: the same Environment tab (Dokploy stores it).
4. Deploy. First build takes a few minutes (npm ci + prisma engines).

### 3. Restore the database contents (no SSH needed)
The empty Postgres gets its schema automatically on boot (`migrate deploy`),
but the bot's data must come from the current machine — Asset rows (mints,
stake vaults, collateral wallets, cap, emoji), FAQs, venues, corrections.

Only the ESSENTIAL config tables are transferred (faqs, faq_categories,
venues, assets, venue_asset_xp, corrections — tiny). The large tables
(price_snapshots, mint_flow_events, search/audit logs) are deliberately
skipped: they regenerate as the bot runs, and the ticker's 24h change
bootstraps from implied prices until snapshots accumulate (~24h).

The paste payload is PG16-safe: all `SET` lines and pg_dump-18 `\restrict`
markers are stripped (PG18-only settings abort the whole transaction on
PG16), gzipped, and base64-encoded into ONE line so the web terminal cannot
mangle a multi-line paste. Restore is atomic via BEGIN/COMMIT.

**Prepare (on the Mac, regenerate at cutover for freshest data):**
```bash
cd ~/Hylo\ Asset\ Live\ Bot
pg_dump -h localhost -U mac --no-owner --data-only --inserts \
  --table=faqs --table=faq_categories --table=venues --table=assets \
  --table=venue_asset_xp --table=corrections hylo_support > essential-data.sql
grep -vE "^(SET |\\\\(restrict|unrestrict))" essential-data.sql | sed '/^BEGIN;$/d; /^COMMIT;$/d' > /tmp/e.sql
{ echo "BEGIN;"; cat /tmp/e.sql; echo "COMMIT;"; } > essential-data-final.sql
gzip -c essential-data-final.sql | base64 | tr -d '\n' | pbcopy
```
The payload (~20 KB, one line) is now on the clipboard.

**Restore (in Dokploy's UI):**
1. Compose deployment → **db** container → **Open Terminal** / Containers tab.
2. Paste this ONE line, replacing `<PASTE>` with the clipboard (Cmd-V):
   ```
   echo '<PASTE>' | base64 -d | gunzip > /tmp/r.sql && psql -U hylo -d hylo_support -f /tmp/r.sql
   ```
3. Expect 45 `INSERT 0 1` lines and a final `COMMIT`.
4. Verify: `psql -U hylo -d hylo_support -c 'SELECT symbol FROM assets;'`
   should list the 7 tracked assets.

(If the VPS ever regains SSH access, a full 1:1 dump works too:
`pg_dump --no-owner --no-privileges --clean --if-exists hylo_support > dump.sql`,
scp it up, and `docker exec -i <pg-container> psql -U hylo -d hylo_support < dump.sql`.)

### 4. Cutover — stop the Mac instance FIRST or immediately after
```bash
# on this Mac: stop the dev-mode bot (it runs in a terminal via npm run dev)
pkill -f "tsx/esm --watch src/index.ts"
```
If both run at once, alerts double-post and ticker nicknames fight — keep the
overlap under a minute.

### 5. Verify from Dokploy's logs
You want to see, in order:
- `All migrations have been successfully applied.` (boot migrations)
- `Starting Hylo Support Copilot` → `Database connection established`
- `Ticker bot online` ×6 (XSOL, XBTC, XHYPE, XZEC, XONYC, eHYUSD)
- `Mint watcher started` then `Watcher progress loaded` (and, on the very first boot only,
  `Hylo API feed checkpoint seeded — alerting from now`)
- Within ~5 minutes: ticker nicknames updating in Discord, and (if anything
  happens on-chain) alerts posting via the feed path.

### 6. Smoke-test the new VPS's network position (once)
```bash
curl -s https://api.hylo.so/v1/status
```
Should return JSON with `lastIndexedSignature` and a recent `latestEventTime`
(within a few minutes of now). If the API is unreachable or stale from the
datacenter IP, the bot automatically falls back to Helius RPC scanning — but
it's worth knowing either way.

## Ongoing

- **Deploys:** push to main → Dokploy rebuilds → migrations apply on boot.
  Downtime is one container restart. Progress is persisted (`watcher_state`
  table), so the next boot replays whatever the feed recorded while the
  container was down — nothing is skipped, and nothing is announced twice
  (`alerted_events` claims each alert once). Events older than 15 minutes
  are recorded in the daily totals but not announced.
- **Rollback / kill switch:** Dokploy → redeploy previous image, or set
  `HYLO_V1_EVENTS_DISABLED=1` in env to force pure-RPC event scanning.
- **Do not** scale the bot service beyond 1 replica.
- Timezone doesn't matter: the daily summary schedules itself in UTC.
- Optionally back up the `db-data` volume (Dokploy's backup settings) — it
  holds the FAQ/venue content the support answers depend on.

## When api.hylo.so refuses us (403 / 429)

Nothing is lost; the bot degrades and then catches up:
- Every call goes through one client (`hylo-http.ts`). On a 403 it logs the
  edge's response once (`api.hylo.so refused this request` — status, `server`,
  `x-vercel-id`, `x-vercel-mitigated`, body snippet): that is what to send
  Hylo to get the server's IP allow-listed. It then backs off per path
  (2 → 5 → 15 → 30 min) instead of retrying every minute.
- Mint/burn: after 3 failed polls the watcher scans via Helius RPC. When the
  feed answers again it replays everything since its last good read
  (de-duplicated), so the daily totals end up complete.
- Pool watch: reads the pools on-chain when market-state is unavailable
  (`Pool watch reading pools on-chain`); it only goes "blind" if RPC fails too.
- Prices: market-state first, on-chain formulas second (as before).

## Running on a second machine (Dokploy ⇄ your Mac)

The bot must run on exactly **one** side at a time. The two sides share nothing but a Cloudflare R2 bucket:
a small "who is running" marker (`handover/lease.json`) and a single data snapshot (`handover/latest.json.gz`, overwritten on every upload so R2 never holds more than one copy; hard cap 200 MB). Each side keeps its own Postgres. Handover is off unless `HANDOVER_HOLDER` is set.

How a switch works: the dashboard writes "mac should run next" into the marker → the Dokploy bot sees it within a
minute, stops, uploads a final snapshot, releases → the Mac bot loads that snapshot into its database and starts.
"Hand back" is the same in reverse. If a side dies without releasing, the other takes over once the heartbeat is
5 minutes stale, from the last periodic snapshot (≤15 min old); the Hylo feed replay and the daily reconcile fill
most of that gap. A side that finds its marker taken stops at once and does **not** upload (its data is the stale copy).

### One-time setup
1. Cloudflare → R2 → create a bucket (e.g. `hylo-bot-handover`) and an API token with *Object Read & Write* on it.
2. Dokploy env: `HANDOVER_HOLDER=dokploy`, `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`;
   redeploy. The bot takes the marker and uploads a first snapshot.
3. Mac: `createdb hylo_live` in Postgres.app; copy every bot variable from Dokploy's Environment tab into `.env.local`
   (gitignored) and add the R2 values plus `LOCAL_DATABASE_URL=postgresql://<you>@host.docker.internal:5432/hylo_live`.
4. `npm run dashboard` → http://127.0.0.1:4747 — **Run on this Mac** / **Hand back to Dokploy**.

Before shutting the laptop: press **Hand back to Dokploy** and wait for "dokploy is running". If you forget, Dokploy
takes over by itself ~5 minutes after the laptop goes quiet.
With the Dokploy API configured, **Run on this Mac** builds the Mac image first (Dokploy keeps running), starts the Mac
bot waiting its turn, and only then asks Dokploy to hand over; once the Mac is running it **stops the whole Dokploy
stack** so it uses no compute. **Hand back to Dokploy** starts the stack, waits until its bot is ready, then asks the
Mac to hand back and removes the Mac container. A **Stop Dokploy stack** button appears when the Mac is running and
Dokploy still is. While the stack is stopped there is no automatic takeover if the laptop dies: open the dashboard and
press **Hand back to Dokploy** (it also works when the Mac has gone quiet).
Without the Dokploy API settings the Dokploy bot simply stays up as a near-idle standby (no Discord login).

Dokploy API settings (in `.env.local`, never committed): `DOKPLOY_URL=https://<your dokploy host>`,
`DOKPLOY_API_KEY=<key from Dokploy → Settings → Profile → API/CLI>`, optionally `DOKPLOY_COMPOSE_ID` (otherwise the
only compose service whose name contains "hylo" is used). Note: a push to master makes Dokploy redeploy, which starts a
stopped stack again; its bot just waits at the gate while the Mac holds the lease.
