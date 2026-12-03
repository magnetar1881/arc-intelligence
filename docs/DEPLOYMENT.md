# Deploying Lensora V2 (PM2 + Nginx)

This guide is for the operator. Nothing in the repository deploys, restarts or reconfigures anything by itself. It does not change Nginx, PM2 or system configuration, does not need a reboot, and does not touch other applications. The default configuration (`SCANNER_MODE=legacy`) behaves like the previous version plus the new pages and read-only API.

Requirements: Node.js 20 or newer (18.15 is the minimum: global `fetch`, `fs.promises.statfs`). V2 adds no npm dependencies.

## 1. Before you pull

Production has local changes that are not in Git (the Google Search Console meta tag in `public/index.html` and a Google HTML verification file in `public/`). Preserve them. Never run `git reset --hard` or `git clean`.

```bash
cd ~/arc-whale-alert
git status --short                       # note every modified or untracked file
mkdir -p ~/lensora-preserve && cp -p public/index.html ~/lensora-preserve/index.html.local
cp -p public/google*.html ~/lensora-preserve/ 2>/dev/null || true
git fetch origin
git stash push -m "prod-local-changes" -- public/index.html   # only if index.html shows as modified
git pull origin <branch-or-main-after-merge>
git stash pop                                                   # re-applies the Google meta tag; V2 edits index.html body only, not <head>
```
If `stash pop` reports a conflict, keep both sides: the `<meta name="google-site-verification" ...>` line must stay inside `<head>`. The verification HTML file is untracked and is not affected by a pull.

## 2. Back up the database (WAL aware)

SQLite runs in WAL mode. Do not copy `whale.db` alone while the app runs. Use an online backup:
```bash
df -h .                                  # you need free space at least the size of data/whale.db
sqlite3 data/whale.db ".backup 'data/whale.backup-$(date +%Y%m%d-%H%M).db'"
# no sqlite3 CLI? this also makes a consistent copy:
node -e "const s=require('sqlite3');const d=new s.Database('data/whale.db');d.run(\"VACUUM INTO 'data/whale.backup.db'\",e=>{console.log(e||'ok');d.close()})"
```
Backups are ignored by Git (`data/*.db*`). Never commit them.

## 3. Install and restart (legacy mode, no behavior change)

```bash
npm install            # no new dependencies; safe to run
cp .env .env.backup    # then ADD the V2 variables from .env.example; keep all existing values
pm2 restart arc-whale --update-env
```
Verify:
```bash
curl -s localhost:3000/api/v2/health      # state "unavailable" with reason "legacy mode" is correct
curl -s localhost:3000/api/whales?limit=2 # existing behavior
pm2 logs arc-whale --lines 30
```
Set `TRUST_PROXY=true` only if your Nginx already forwards `X-Forwarded-For`; this guide does not change Nginx. Set `V2_OPS_TOKEN` to enable protected diagnostics.

## 4. Shadow mode (compare, do not switch)

Prerequisites: `SCANNER_ENABLED=true` (existing), at least 6 GiB free disk, a recent backup.
```bash
# .env
SCANNER_MODE=shadow
SHADOW_DURATION_MIN=60
pm2 restart arc-whale --update-env
```
Shadow writes only to `data/shadow.db`, never to `whale.db`, for the configured time, then writes `data/shadow-report.json` (ignored by Git). The legacy scanner keeps running. Review the report: missing legacy transactions, amount and direction mismatches, shadow-only transactions (expected: legacy applied a sender cooldown), duplicates (must be 0), plus RSS, CPU and disk growth. Check resources while it runs:
```bash
pm2 describe arc-whale | grep -i "memory\|cpu"; ps -o rss,pcpu,cmd -p $(pm2 pid arc-whale); df -h .; ls -l data/
```
Shadow never becomes adaptive by itself. Set `SCANNER_MODE=legacy` and restart to end it early.

## 5. Activate the adaptive scanner

```bash
npm run v2:migrate -- --dry     # lists pending additive migrations
npm run v2:migrate              # creates v2_* tables only; legacy tables are not touched
# .env
SCANNER_MODE=adaptive
SCANNER_START_LOOKBACK_BLOCKS=0   # or SCANNER_START_BLOCK=<block>; explicit and documented
pm2 restart arc-whale --update-env
curl -s localhost:3000/api/v2/coverage
```
In adaptive mode the legacy scanner is not started (one authoritative writer). Legacy tables stop receiving new rows; `/api/whales` is served from canonical data in the same row shape. Coverage starts at the chosen block; history before it is only the legacy partial data. Optional bounded history: `npm run v2:backfill -- --from <block> --to <block>` (resumable, idempotent, respects the disk guard).

## 6. Protocol intelligence and Sentinel

```bash
PROTOCOL_INTEL_ENABLED=true      # loads the verified registry (adaptive mode)
SENTINEL_ENABLED=true            # incidents come only from verified records you add; none are shipped
pm2 restart arc-whale --update-env
```
Verified incident records go in a JSON file (`SENTINEL_CURATED_FILE`, format in `src/v2/security/curated/incidents.json`). External security sources stay blocked: see `docs/SECURITY_SOURCES.md`.

## 7. Health and monitoring

`GET /api/v2/health` (public, sanitized): `healthy`, `catching_up`, `degraded`, `paused`, `stale`, `unavailable`. Anything except `healthy` should be looked at: `degraded` means a block range is not indexed yet or errors occurred; `paused` means free disk is below `DISK_MIN_FREE_GIB`. Protected diagnostics: `curl -H "x-ops-token: $V2_OPS_TOKEN" localhost:3000/api/v2/ops/diagnostics` (RSS, database and WAL size, disk, RPC statistics, maintenance). Retention runs every 10 minutes in bounded batches and never runs `VACUUM`; the file does not shrink by itself.

## 8. Rollback

Rollback never depends on destructive migrations: V2 tables are additive and harmless to older code.
1. Feature rollback (preferred): set `SENTINEL_ENABLED=false`, `PROTOCOL_INTEL_ENABLED=false`, `SCANNER_MODE=legacy`, then `pm2 restart arc-whale --update-env`. The legacy scanner resumes exactly as before.
2. Code rollback: `git log --oneline` to find the previous commit, then `git switch --detach <sha>` (non-destructive) and `pm2 restart arc-whale --update-env`. Return later with `git switch <branch>`.
3. Data rollback: stop the app (`pm2 stop arc-whale`), keep the current `data/whale.db`, `-wal` and `-shm` files aside, restore the backup copy as `data/whale.db`, start the app. Never delete `-wal`/`-shm` files while the app is running.

Limitations: while adaptive mode was active, the legacy tables (`whales`, `wallets`, `signals`) received no new rows, so after rolling back, legacy pages show a gap for that period; V2 data for the period remains in the `v2_*` tables. A restored backup loses everything written after it was taken. Old application versions do not read V2 tables.

## 9. Initial production configuration (recommended)

Start with defaults and `SCANNER_MODE=legacy`, run shadow for 60 to 120 minutes, review the report, then adaptive with `SCANNER_BATCH_MAX=500`, `SCANNER_POLL_MS=5000`, `RETENTION_RAW_DAYS=7`, `DISK_MIN_FREE_GIB=5`. Enable protocol intelligence and Sentinel after adaptive is stable. Leave `V2_AI_ENABLED=false` until you want AI explanations (deterministic text works without it). Expected resource use is not claimed: see `docs/BENCHMARKS.md` for what was and was not measured.
