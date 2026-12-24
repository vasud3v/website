# SUPABASE-ON-GITHUB-ACTIONS — MASTER MEMORY / HANDOFF DOC
(Written 2026-11-24. Source repo: `iamoxyg3nnn-cloud/chuglii-supabase`, local clone
`/tmp/cs-fix` = `C:\Users\basud\AppData\Local\Temp\cs-fix` on master.
Second repo to port everything to: `C:\Users\basud\OneDrive\Desktop\Supabase-Actions`
= GitHub `lawdachuss/supabase-actions` — older, diverged copy of the same workflow.)

=====================================================================
## 1. HOW THE SYSTEM WORKS (architecture)
=====================================================================
- One job `supabase` in `.github/workflows/supabase-host.yml` runs Supabase
  (docker compose: db/postgres, kong, studio, redis, inbucket-mail, edge functions)
  on a GitHub free runner for ~5h45m, then gracefully shuts down, saves a full
  state backup, and self-chains the next session (watchman auto-dispatches on
  latest master commit; hourly schedule is backup).
- State flow:
  * Keepalive step snapshots every 30s (was 60s): pg_dump dir-format dumps of
    ALL databases + runtime settings + pgsodium key + Redis RDB/AOF + inbucket
    mail + edge functions -> `supabase/supabase-state.tar.zst` (~20MB after purge).
  * Each snapshot pushed to: GitHub Actions Cache (slot saves, throttled),
    Cloudflare KV (throttled 600s, sha-skip), GitHub Release `live-backup`,
    Hugging Face private dataset (throttled 43200s = 12h; shutdown push always), Discord webhook.
  * End of run (always()): final backup -> `actions/cache/save@v6` keys
    `supabase-db-live-<run_id>-<attempt>-final` AND new
    `supabase-pgdata-<run_id>-<attempt>-final` (PGDATA fast path).
- Restore path next session: `actions/cache/restore@v6` (restore-keys
  `supabase-db-live-`) -> if miss, GitHub Release `live-backup` -> if miss,
  Cloudflare KV (6-way parallel chunk download). PGDATA fast path tries
  `supabase-pgdata-` key first: untar of raw postgres data dir + start =
  skips init/preflight/pg_restore entirely (~3-4 min total boot); dump path
  remains authoritative fallback (smoke checks verify PG_VERSION, SELECT 1,
  user table count; on any failure falls back automatically).
- Health: every 60s; 3 consecutive failures -> run fails -> self-chain
  replacement dispatch. `concurrency: group: supabase-host, cancel-in-progress: false`
  (new runs QUEUE, never kill the live session).
- Job hard cap 360 min; workflow job timeout 359 min; live max ~5h45m so the
  `if: always()` cache-save always gets shutdown budget.

=====================================================================
## 2. BUGS FOUND & FIXED (chronological, all verified in runner logs)
=====================================================================
### F1. HF backup failures — vault hit 100.32 GB quota
- HF free vault filled up. Cleaned to 575.3 MB via API deletes; quota probe
  confirmed uploads work again.
- Commits: 174cc94/9430551/88ab86d/f4cc1dd/ff42a98/d6ef006/b801985/e18f82d/d11f36e
  (retries/retention, directory-format dumps, zstd, restore tuning, quota
  backoff marker `.hf-storage-full`).

### F2. New-format dumps never extracted -> restore crash
- Extraction allowlist matched `.d` DIRECTORY entries (skipped) but not their
  CONTENTS, so directory-format dumps never extracted -> preflight found
  nothing -> restore crashed. Fix: added `db-backups/db-XXXXXXXX.d/*` and
  `./db-backups/db-XXXXXXXX.d/*` patterns. Commit 736f6ee.

### F3. Snapshot-killer: restore staged dumps at /tmp/db-XXXXXXXX.d
- Restore staged dumps INSIDE the db container at `/tmp/db-XXXXXXXX.d`;
  leftover dir made next pg_dump fail "File exists" killing ALL snapshots
  (data-loss risk). Fix: clean before dump + clean after restore.
  Also perf: wal_level=minimal, max_wal_senders=0, max_replication_slots=0
  during restore (guaranteed revert+restart after); reuse preflight-staged
  dumps (skip double docker cp); KV chunk downloads 6-way parallel.
  Commit 4d95650.

### F4. PGDATA fast path (biggest speed win)
- Final backup clean-stops postgres (`docker compose stop db -t 120`), tars
  `volumes/db/data` + `db-config-snapshot` -> `supabase-pgdata.tar.zst`,
  saved as separate cache key. Restore fast path untars + starts postgres,
  skipping init scripts/settings/preflight/pg_restore. db service bind-mounts
  workspace `.:/mnt/host:Z` so pg_dump writes dumps straight to runner disk
  and pg_restore reads back — zero `docker cp` both directions.
  Prune covers `supabase-pgdata-` keys (keep 2). Commit b3f0eab.

### F5. Malformed JSON row in Kong access logs crashed restore
- `_analytics.log_events_<uuid>` tables (Kong HTTP access logs, 3.6M rows,
  2.66GB single COPY file `3864.dat`) contained a malformed JSON row aborting
  pg_restore COPY. Fix (commits d4afb55/a166c0f/3d1d1b5):
  * snapshot-state.sh truncates `log_events%` tables before dump
    (DO $$ ... TRUNCATE loop) + writes `./.log-purge-active` marker
  * restore filters `log_events` TABLE DATA from TOC:
    `grep -vE 'TABLE DATA [^ ]+ log_events'` — NOTE: first attempt
    `'TABLE DATA log_events'` FAILED because pg_restore --list lines are
    `TABLE DATA <schema> <table>` (schema sits between desc and table name).
    Confirmed via temp debug workflow run 45250263075 printing real TOC lines.
  * byte-growth guard replaced by structural completeness check
    (2026-12-24): archive shrinking a small amount is normal DB churn /
    zstd variance and no longer fails. Shutdown now requires every DB from
    the restored baseline manifest to still be present with a valid
    pg_dump `toc.dat`, `globals.sql` + readable archive, plus freshness
    (`state-ts` newer than last snapshot and restored baseline).
    `.log-purge-active` is no longer needed for the guard.
  * Applied to BOTH pg_restore branches (postgres branch and template1/create).
- RESULT: snapshot 546-573MB -> 20.4MB (~30x smaller).
- log_events purge is INTENTIONAL data loss: ephemeral Kong access logs, app
  never reads them, they refill from live traffic; only Studio Logs history lost.

### F6. Snapshot archive failure — pg_dump dir permissions
- pg_dump creates dump dirs 0700 as container user; runner-side tar got
  "Permission denied" -> archive never updated. Fix: `docker compose exec -T db
  chmod -R a+rX` after dump. Commit 8a2b23c.

### F7. Mid-run slot cache saves INVISIBLE to restore action (subtle!)
- `@actions/cache` version hash = sha256 of path STRINGS AS-GIVEN + compression
  method + versionSalt '1.0' (verified by reading @actions/cache@4.1.0 source:
  getCacheVersion uses `paths`, NOT the resolved cachePaths).
- save-actions-cache.cjs passed `supabase/supabase-state.tar.zst` (no `./`)
  while actions/cache/restore@v6 uses `${{ env.BACKUP_FILE }}` =
  `./supabase/supabase-state.tar.zst` (WITH `./`) -> different hash -> restore
  could never find slot entries. Fix: cjs now passes `process.env.BACKUP_FILE`
  verbatim. Commit 152a6f4.

### F8. ARCHIVE GREW ~20MB EVERY SNAPSHOT (the real HF storage killer!)
- Seen in run 45252108992 logs: uploads 21.4MB -> 41.8MB -> 62.2MB per tick.
- Cause: F6's chmod a+rX made dump dirs READABLE but NOT DELETABLE by the
  runner user. `rm -rf db-backups.previous` failed (non-owner can't delete
  files inside a 0755 dir owned by container user), then
  `mv db-backups db-backups.previous` moved db-backups INSIDE the existing
  dir -> nested `db-backups.previous/db-backups/db-...` every tick ->
  archive grew ~20MB/snapshot -> every HF push uploaded the bloat -> quota.
- Fix (commit be67b99):
  * `chmod -R a+rwX` (writable => deletable) instead of a+rX
  * `sudo rm -rf "$DB_OLD" 2>/dev/null || rm -rf ... || true` belt-and-braces
    for both rm sites of db-backups.previous
- HF push throttled to every 12h (HF_PUSH_INTERVAL default 43200s), with
  sha-skip when archive unchanged; FORCE_PUSH=1 at shutdown still always
  pushes. HF is latest-only by default (HF_MAX_DAILY=0; cmd_prune removes
  daily copies) and storage-cap squashes are cooldown-limited
  (HF_SQUASH_COOLDOWN_HOURS=36).

### F9. Slow shutdown/restart - fixed earlier
- Stop Supabase services now 21s (was many minutes): stop -t timeouts,
  clean-stop postgres before tar.
- 2026-12-24 shutdown parallelization (run #31 measured ~81s final step):
  * snapshot-state.sh captures runtime settings / postgresql.auto.conf /
    pgsodium key / Redis RDB+AOF in parallel with the DB dumps.
  * CF KV stays sequential (cred rotation can repack); afterward GitHub
    Release, Hugging Face, Discord, and mid-job Actions cache upload run
    concurrently. HF/Discord reuse one shutdown validation + SHA instead of
    each doing full `tar -tf` + `sha256sum`; keepalive ticks still validate
    inside the push scripts only when a push is actually due.
  * `CAPTURE_PGDATA=1` moved PGDATA capture into snapshot-state.sh after pack;
    PGDATA tar overlaps offsite uploads, and `docker compose down --timeout 5`
    runs after PGDATA as a background job overlapped with uploads. Workflow
    still has its idempotent always() stop-services cleanup step.
  * Workflow verifier extracts manifest/globals/toc.dat/state-ts in ONE tar
    pass (state-ts is last archive member so the full stream is still read);
    all structural/freshness/baseline checks remain fail-closed.
  * Expected final step ~35-45s; verify against next completed session.

### F10. Hugging Face storage 7+ GiB despite ~250 MiB archive
- Live check: visible tree was only ~747 MiB (`latest` + 2 `daily` copies
  at ~249 MiB each), while `usedStorage` was 4.98 GB (peak logs 7.06 GiB)
  with only 1 commit. Restore uses only `latest/`; `daily/` was pure
  amplification (3x copies).
- Every push creates a new ~250 MiB LFS/Xet blob; auto-squash ran almost
  every push because `used` was read pre-upload and compared post-upload.
  HF quota effects from `super_squash_history` lag up to 36h, so old blobs
  kept counting during GC and the stale threshold kept re-squashing.
- Fix: `HF_MAX_DAILY=0` (latest-only; prune deletes existing daily copies),
  post-upload `usedStorage` read, 36h cooldown for storage-triggered squash
  (`HF_SQUASH_COOLDOWN_HOURS`), commit-threshold squash still deterministic,
  and `HF_PUSH_INTERVAL=43200` (12h). One-time `prune --squash` removes the
  current daily copies; let HF GC drain up to 36h and verify with `list`.
- Follow-up hardening: prune also refreshes the manifest `daily` pointer
  when daily copies are removed, and non-shutdown pushes honor
  `HF_PUSH_INTERVAL` via the remote manifest timestamp on fresh runners
  (snapshot-state sets `HF_REMOTE_THROTTLE=1`; shutdown sets it to `0`).
- Cleanup applied 2026-12-24T05:41Z: removed both `daily/` files and squashed;
  visible tree is now 249.25 MB (latest only, 1 commit), while usedStorage
  remains 4.63 GiB until HF's async GC finishes.

=====================================================================
## 3. MEASURED TIMINGS (run 45252108992, commit 8a2b23c)
=====================================================================
- Setup+checkout: 1s | Restore state cache: 3.5s (HIT 573MB @230MB/s)
- PGDATA cache restore: 0.2s (miss — first capture pending at that time)
- Super-fast startup: 45s | Restore full state: 22s
- Start containers + restore DB: 1m57s | Verify: 2s
- TOTAL TO LIVE: 3m15s (was 9m35s originally, 7m04s mid-way)
- Final backup: 1m47s | Stop services: 21s | Cache save: 2.5s
- Expected with PGDATA fast path once captured: ~3-4 min total.

=====================================================================
## 4. OPERATIONAL RULES (critical!)
=====================================================================
- NEVER run two sessions concurrently — concurrency group QUEUES new runs;
  to switch commits, CANCEL the active run, then dispatch the fixed commit.
- Watchman auto-dispatches on latest master shortly after push, sometimes on
  BROKEN commits — always check `headSha` of in-progress runs; cancel stale
  and dispatch the good commit. Watchman is EXTERNAL (not in repo workflows).
- Cancelling a live session = graceful shutdown: final backup still runs
  (~1m47s) then stops; ~6 min of writes can be lost in the window before
  cancel is issued — disclose to user.
- HF_TOKEN secret value can never be read directly (only *** in logs).
- Live logs 404 via API until run completes; job-level logs endpoint also
  flaky mid-step. Poll `runs/<id>/jobs` steps for progress; download logs
  after completion: `gh api repos/<repo>/actions/runs/<id>/logs > x.zip`.
- gh CLI authed as `iamoxyg3nnn-cloud`. Repo: iamoxyg3nnn-cloud/chuglii-supabase.
- Local machine: Windows/Git-Bash; edit tool needs Windows paths
  (C:\Users\basud\AppData\Local\Temp\cs-fix\...); python needs
  encoding='utf-8'; NO local Docker/pg_restore/zstd — inspect on runner via
  temp debug workflows; use `pip install zstandard` + python tarfile.
- audit-restore.yml CI drift guard: update needles when changing dump flags.
- Actions cache quirk: only `-final` (and now fixed slot) entries restore via
  actions/cache/restore; abnormal endings force KV fallback (6-way parallel).
- Commit messages: avoid backticks inside heredoc-less -m (shell eats them);
  use `git commit -F -` with heredoc.

=====================================================================
## 5. COMMIT LEDGER (chuglii-supabase master)
=====================================================================
736f6ee extraction allowlist fix (dump dir contents)
4d95650 snapshot-killer /tmp staging fix + restore perf
b3f0eab PGDATA fast path + /mnt/host:Z mount
d4afb55/a166c0f/3d1d1b5 log_events purge + TOC filter
8a2b23c chmod a+rX after dump (tar read fix)
152a6f4 realtime: 30s cadence + BACKUP_FILE version-hash fix + KV 600s
be67b99 storage fix: a+rwX + sudo rm + HF 30-min throttle  <- LATEST
(temp debug workflow debug-toc.yml created twice, then REMOVED)

=====================================================================
## 6. PENDING / NEXT STEPS
=====================================================================
- Run 45255876825 (be67b99) was dispatched and stuck pending on runner
  provisioning at last check — verify it went LIVE, then verify:
  1) snapshots stay ~20MB (no growth across ticks) — F8 fix
  2) HF pushes only every ~12h (shutdown push aside) — F8 fix
  3) slot saves restorable next session (F7 fix) — check restore step log
     line "Cache restored from key: ...-slot-N"
  4) first PGDATA capture at session end -> next boot via fast path
- User decision pending: delete HF_TOKEN secret (much less urgent now).
- If restore still slow after fast path: VPS migration is the endgame lever
  (4-vCPU free runner is the ceiling).

=====================================================================
## 7. PORTING TO Supabase-Actions REPO (lawdachuss/supabase-actions)
=====================================================================
Local: C:\Users\basud\OneDrive\Desktop\Supabase-Actions
Remotes: origin=lawdachuss/supabase-actions, target=apunabhibhilegendhai/Supabase-Actions
BOTH REMOTES RETURN 404 with gh auth iamoxyg3nnn-cloud (private or gone).

### PORT STATUS: DONE LOCALLY (commit 6365e4e on master, NOT pushed — user chose local-only)
Ported 2026-11-24 by copying the fixed pipeline files wholesale (target was an
older generation of the same lineage — .tar.gz era, no unique logic to preserve;
its GUC commits were superseded by better approaches in chuglii-supabase):
  .github/workflows/supabase-host.yml   (581-line diff replaced)
  supabase/utils/snapshot-state.sh      (217)
  supabase/utils/cloudflare-backup.sh   (367)
  supabase/utils/audit-restore.sh       (41)
  supabase/utils/save-actions-cache.cjs (22 — the BACKUP_FILE version-hash fix)
  supabase/utils/prune-caches.sh        (2)
  supabase/docker-compose.yml           (7 — .:/mnt/host:Z mount)
  supabase/utils/huggingface-backup.sh  (NEW)
  supabase/utils/discord-backup.sh      (NEW)
Left untouched (divergent but working helper tools, not pipeline): gen-token.py,
generate-keys.sh, add-new-auth-keys.sh, check-email-status.sql,
confirm-all-users.sql, dump-keys.yml, audit-restore.yml (already identical).
All validated: YAML OK, bash -n OK, node --check OK.
Untracked in that repo (user's own, left alone): supabase/migrations/104-106-*.sql,
worker/.
NOTE: HF/Discord backups on that repo auto-skip until secrets HF_TOKEN/HF_REPO
(+ optional vars.HF_REPO) and DISCORD_BACKUP_WEBHOOK are added there.
To deploy: user pushes master from their own account, then verify first session
(20MB flat snapshots, 30-min HF cadence, slot saves restorable, PGDATA capture
at session end).
