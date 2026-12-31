# Task Checklist: Fix GitHub Actions Problems

Plan: [tasks/plan.md](file:///c:/Users/basud/OneDrive/Desktop/chuglii/tasks/plan.md)

## Phase 1: Quick Workflow & Diagnostics Fixes

### Task 1: Fix broken Go module cache in `ci.yml`
**Description:** Add `cache-dependency-path: backend/go.sum` to `actions/setup-go@v6` so CI stops failing cache lookup (`Dependencies file is not found in ...`) and re-downloading Go modules on every push.

**Acceptance criteria:**
- [ ] `actions/setup-go@v6` specifies `cache-dependency-path: backend/go.sum`.
- [ ] No `Restore cache failed` or `Primary key was not generated` warning appears on the next CI run.

**Verification:**
- [ ] Validate YAML syntax (e.g. `python -c "import yaml; yaml.safe_load(open('.github/workflows/ci.yml'))"`)
- [ ] Manual check on next `ci` run log that cache restores/saves.

**Dependencies:** None
**Files likely touched:** `.github/workflows/ci.yml`
**Estimated scope:** XS (1 file)

### Task 2: Upgrade `live-sync.yml` actions to Node 24
**Description:** Upgrade `actions/checkout@v4` to `actions/checkout@v5` and `actions/setup-python@v5` to `actions/setup-python@v6` (matching other workflows) and set `FORCE_JAVASCRIPT_ACTIONS_TO_NODE24: 'true'` if needed to clear the Node.js 20 deprecation warnings.

**Acceptance criteria:**
- [ ] `live-sync.yml` uses Node 24-compatible action versions.
- [ ] No `Node.js 20 is deprecated` warning appears on the next `Watch Live Sync` run.

**Verification:**
- [ ] Validate YAML syntax for `.github/workflows/live-sync.yml`.
- [ ] Manual check on next `Watch Live Sync` run log.

**Dependencies:** None
**Files likely touched:** `.github/workflows/live-sync.yml`
**Estimated scope:** XS (1 file)

### Task 3: Log translation failure reasons in `live_worker.py`
**Description:** In `translate_missing()` in `backend/scraper/live_worker.py`, log why rows failed translation (empty return from `translate_title` vs non-2xx Supabase PATCH status) so `translated 0/3 titles` is diagnosable instead of silent.

**Acceptance criteria:**
- [ ] Failed `translate_title` calls and HTTP >= 300 PATCH responses emit concise log lines with stream ID / status.
- [ ] Happy path output remains unchanged.

**Verification:**
- [ ] `python -m py_compile backend/scraper/live_worker.py`
- [ ] Manual check on next `Watch Live Sync` run when new untranslated titles exist.

**Dependencies:** None
**Files likely touched:** `backend/scraper/live_worker.py`
**Estimated scope:** S (1 file)

## Checkpoint: After Tasks 1–3
- [ ] Both workflow YAML files parse cleanly
- [ ] `live_worker.py` compiles cleanly
- [ ] Review quick-win diff with user before Phase 2

---

## Phase 2: Processor Timeout, Disk Guard & Runner Concurrency

### Task 4: Increase `processor.yml` shutdown drain headroom
**Description:** Lower `SESSION_DURATION` in `.github/workflows/processor.yml` from `'330m'` to `'315m'` (giving 35m drain headroom before `timeout-minutes: 350`) so a slow upload finishing near session end no longer triggers GitHub's hard cancel (as seen in `#50`).

**Acceptance criteria:**
- [ ] `SESSION_DURATION` leaves >= 30 minutes of drain headroom below `timeout-minutes: 350`.
- [ ] No regression in `schedule-next` handoff.

**Verification:**
- [ ] Validate YAML syntax for `.github/workflows/processor.yml`.
- [ ] Confirm in the next fleet run that `node-6a` and `node-6b` exit with code `0` well before 350m.

**Dependencies:** None
**Files likely touched:** `.github/workflows/processor.yml`
**Estimated scope:** XS (1 file)

### Task 5: Recover from low disk space in `worker.go`
**Description:** When `D:/videos` falls below `cfg.MinFreeGB` in `workerLoop` (`backend/processnode/worker.go`), run a safe cleanup of orphaned/expired temp files and cache entries (never touching active jobs) before sleeping, and stop stalling forever if the session is near shutdown.

**Acceptance criteria:**
- [ ] Triggering the low-disk guard attempts safe orphan/cache eviction once before pausing.
- [ ] Active job directories are never deleted.
- [ ] Logs freed bytes and current free GB clearly (no blind spam loop).

**Verification:**
- [ ] `go build ./...` (in `backend/`)
- [ ] `go test ./processnode/ -count=1` (in `backend/`)

**Dependencies:** Task 4
**Files likely touched:** `backend/processnode/worker.go`, `backend/processnode/*_test.go`
**Estimated scope:** M (2–3 files)

### Task 6: Capture FFmpeg stderr on failure in `media.go`
**Description:** Ensure `runFFmpeg` / `transcode` in `backend/processnode/media.go` captures and attaches the tail of FFmpeg stderr so failures stop logging empty `ffmpeg: exit status 1: `.

**Acceptance criteria:**
- [ ] Transcode failure warnings and returned errors include the last meaningful stderr lines when available.
- [ ] Duration mismatch in `audio-fix` logs source vs output duration clearly.

**Verification:**
- [ ] `go build ./...` (in `backend/`)
- [ ] `go test ./processnode/ -count=1` (in `backend/`)

**Dependencies:** None
**Files likely touched:** `backend/processnode/media.go`, `backend/processnode/*_test.go`
**Estimated scope:** S (1–2 files)

### Task 7: Resolve GitHub Actions runner concurrency starvation
**Description:** Decide and implement the concurrency budget so `Chuglii Fleet` (currently 14 simultaneous jobs) stops queuing `Watch Live Sync` for 40m–1h35m and `ci` for 2h30m (e.g., tune `recorder_count`, lower fleet concurrency footprint, or decouple `Watch Live Sync` schedule/runner).

**Acceptance criteria:**
- [ ] Confirmed target concurrency strategy with user.
- [ ] `Watch Live Sync` and `ci` start within a few minutes instead of 40m–2.5h.

**Verification:**
- [ ] Compare queue wait time (`startedAt - createdAt`) on the next `Watch Live Sync` and `ci` runs via `gh run view`.

**Dependencies:** User confirmation on fleet sizing open question in `tasks/plan.md`
**Files likely touched:** `.github/workflows/fleet.yml` and/or repo variables (`RECORDER_NODES` / `PROCESSOR_NODES`), `.github/workflows/live-sync.yml`
**Estimated scope:** M (1–3 files)

## Checkpoint: After Tasks 4–7
- [ ] `go build ./...` and `go test ./processnode/ -count=1` pass in `backend/`
- [ ] Confirm `processor (node-6b)` exits cleanly without hitting 350m timeout
- [ ] Confirm queue wait times improve for `Watch Live Sync` and `ci`

---

## Phase 3: Upload/Download Host Resilience

### Task 8: Tune Uploadg quota cooldown and 10 GB tus buffer recovery
**Description:** Address the Uploadg errors seen in `#52` (`daily download-quota cooldown`, `daily upload budget exhausted — all 8 configured accounts at cap 40/day`, `tus 422 pending resumable upload buffer limit (10 GB) exceeded`, and Turnstile CF helper timeouts). Ensure pending tus uploads are cancelled cleanly on failure and exhausted accounts rotate/skip quickly without burning worker time.

**Acceptance criteria:**
- [ ] 422 buffer-limit responses trigger immediate cancel/cleanup of stale tus uploads or fast account rotation.
- [ ] Exhausted upload budget skips Uploadg cleanly for the cooldown window without repeated noisy warnings.
- [ ] Existing Uploadg rotation/buffer/cancel unit tests pass.

**Verification:**
- [ ] `go test ./uploader/ ./processnode/ -count=1` (in `backend/`)

**Dependencies:** Task 5
**Files likely touched:** `backend/uploader/uploadg.go`, `backend/uploader/uploadg_tus.go`, related `*_test.go`
**Estimated scope:** M (2–4 files)

### Task 9: Reduce blocking from PeeStream 429 & AnonDrop 504/deadline aborts
**Description:** Investigate PeeStream's 35m queue-full backoff (`uploader.go:900`) and AnonDrop's 504/no-download-link/2.8 GB interrupted downloads so a single throttled host doesn't stall a worker's upload phase for 2 hours.

**Acceptance criteria:**
- [ ] PeeStream 429 backs off the host immediately without stalling unrelated hosts in the same job.
- [ ] AnonDrop 504 / missing download link fails fast with clear retry/fallback to alternate master host (e.g., MewPocket/Uploadg/GoFile).

**Verification:**
- [ ] `go test ./uploader/ ./processnode/ -count=1` (in `backend/`)

**Dependencies:** Task 8
**Files likely touched:** `backend/uploader/uploader.go`, `backend/uploader/filehost.go` (or PeeStream/AnonDrop uploader files), `backend/processnode/`
**Estimated scope:** M (2–4 files)

## Checkpoint: After Tasks 8–9
- [ ] `go build ./...` and `go test ./uploader/ ./processnode/ ./manager/ ./notifier/ ./database/ ./config/ ./uploadkeys/ -count=1` pass

---

## Phase 4: Scraper Reliability & Minor Cleanups

### Task 10: Mitigate scraper timeouts, dead hosts & proxy exhaustion
**Description:** Address the `574x` `curl(28)` timeouts, `56x` `All 4 proxies failed for madouhd.cc`, `15x` Cloudflare challenges on `madouhd.cc`, `11x` proxy failures on `hotscopes.net`, `19x` DNS failures on `vod1/vod3.ttbfp2.com`, and `9x` HTTP 403 on `fangsung.com`. Add fast host circuit-breaking / shorter connect timeouts for dead DNS/proxy hosts so healthy feeds get more slice time.

**Acceptance criteria:**
- [ ] Dead DNS hosts (`vod1/vod3.ttbfp2.com`) and repeatedly failing proxy targets cool down instead of burning 20s timeouts per request.
- [ ] Scraper logs show a sharp drop in repeated `curl(28)` and proxy exhaustion lines per session.

**Verification:**
- [ ] `python -m py_compile backend/scraper/net.py` and affected scraper modules.
- [ ] Check next `Chuglii Fleet` scraper job log error counts.

**Dependencies:** None (can run in parallel with Phase 3)
**Files likely touched:** `backend/scraper/net.py`, feed modules as needed
**Estimated scope:** M (2–4 files)

### Task 11: Clear Kong deprecated `rate-limiting` config warning
**Description:** Update deprecated `config.*_timeout` keys in `backend/infra/supabase/` Kong config to the new `config.*.timeout` format.

**Acceptance criteria:**
- [ ] No `rate-limiting: config.*_timeout is deprecated` warning in `supabase` job logs.

**Verification:**
- [ ] Grep `backend/infra/supabase/` for deprecated keys; confirm clean boot in next fleet run.

**Dependencies:** None (can run in parallel with any phase)
**Files likely touched:** `backend/infra/supabase/` Kong config
**Estimated scope:** XS (1 file)

## Checkpoint: Complete
- [ ] All CI unit tests and builds pass
- [ ] Next `ci`, `Watch Live Sync`, and `Chuglii Fleet` runs verified clean (no timeout cancellations, working Go cache, no Node 20 warnings, reduced host/scraper errors)
