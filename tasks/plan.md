# Implementation Plan: Fix GitHub Actions Fleet, CI & Live-Sync Problems

Source evidence: GitHub Actions run logs for `Chuglii Fleet` (`#49`–`#52`), `Watch Live Sync` (`52183168558`, `52209418186`), and `ci` (`51987644006`) analyzed on 2026-12-28.

## Overview

Six concrete problems were found across the completed GitHub Actions runs:
1. `processor (node-6b)` hits its 350-minute hard timeout (cancelling fleet runs `#49` and `#50`) due to low disk space stalling worker claims and tight headroom between `SESSION_DURATION: '330m'` and `timeout-minutes: 350`.
2. Short scheduled/push workflows (`Watch Live Sync` waiting 40m–1h35m, `ci` waiting 2h30m) are starved by the 14 concurrent long-lived fleet jobs hitting the hosted runner concurrency cap.
3. Upload/download host failures in `processors` (Uploadg daily download-quota cooldown, daily upload cap 40/day, tus 10 GB pending buffer 422, Turnstile helper timeout; PeeStream 429 35m queue-full backoff; AnonDrop 504/no-download-link/context deadline exceeded; Pixhost TLS timeout).
4. FFmpeg transcode failures log empty stderr (`ffmpeg: exit status 1: `) and `audio-fix` produces duration mismatches (e.g. `3600s` vs `7202s`) before escalating.
5. Scraper hit `574x` `curl(28)` timeouts, `56x` `All 4 proxies failed for madouhd.cc`, `15x` Cloudflare challenges on `madouhd.cc`, `11x` proxy exhaustion on `hotscopes.net`, `19x` DNS failures on `vod1/vod3.ttbfp2.com`, and `9x` HTTP 403 on `fangsung.com`.
6. Workflow hygiene & caching bugs: `ci.yml` Go cache never hits (missing `cache-dependency-path: backend/go.sum`), `live-sync.yml` triggers Node.js 20 deprecation warnings (`checkout@v4`, `setup-python@v5`), `live_worker.py` silently logs `translated 0/3 titles` with no reason, and Supabase Kong emits deprecated `rate-limiting: config.*_timeout` warnings.

## Architecture Decisions

- **Fail fast with quick workflow wins first (Phase 1):** Fix `ci.yml` caching, `live-sync.yml` Node 24 action versions, and `processor.yml` timeout headroom before touching Go/Python runtime code.
- **Keep `schedule-next` resilient while preventing hung processors (Phase 2):** Give `processor` jobs a wider drain window (`SESSION_DURATION: '315m'` vs `timeout-minutes: 350`) and add active disk cleanup / cache eviction when `D:/videos` falls below `MinFreeGB` instead of spinning forever on `pausing claims`.
- **De-crowd GitHub runner concurrency deliberately (Phase 2):** Evaluate reducing default recorder count or moving `Watch Live Sync` / `ci` off saturated peak hours so they stop waiting 1–2.5 hours in queue.
- **Preserve retry budgets on upstream throttling (Phase 3):** Make PeeStream/Uploadg/AnonDrop failures fail fast or rotate accounts cleanly without burning 2-hour job windows.
- **No blind suppression:** Log real FFmpeg stderr and translation failure causes instead of swallowing errors.

## Task List

See [tasks/todo.md](file:///c:/Users/basud/OneDrive/Desktop/chuglii/tasks/todo.md) for the full ordered checklist with acceptance criteria and verification commands.

### Phase 1: Quick Workflow & Diagnostics Fixes
- Task 1: Fix broken Go module cache in `.github/workflows/ci.yml` (`S`)
- Task 2: Upgrade `live-sync.yml` actions to Node 24 (`S`)
- Task 3: Log failure reasons in `backend/scraper/live_worker.py` `translate_missing()` (`S`)

### Checkpoint: Quick Wins
- Verify `ci.yml` and `live-sync.yml` YAML validity, Go/Python syntax, and push/trigger dry verification.

### Phase 2: Processor Timeout, Disk Guard & Runner Concurrency
- Task 4: Increase `processor.yml` drain headroom (`SESSION_DURATION` vs `timeout-minutes`) (`XS`)
- Task 5: Add stale temp/cache cleanup when `D:/videos` hits `MinFreeGB` in `backend/processnode/worker.go` (`M`)
- Task 6: Capture FFmpeg stderr on failure in `backend/processnode/media.go` (`S`)
- Task 7: Resolve hosted runner queue starvation (`fleet.yml` concurrency/node count vs `live-sync.yml` / `ci.yml`) (`M`)

### Checkpoint: Processor & Fleet Stability
- Run `go build ./...` and `go test ./processnode/ ./uploader/ -count=1` and review fleet node budget with the user.

### Phase 3: Upload/Download Host Resilience
- Task 8: Audit and tune Uploadg quota/buffer handling (`uploadg.go`, `uploadg_tus.go`) (`M`)
- Task 9: Reduce wasted wait time on PeeStream 429 queue-full backoff and AnonDrop 504/deadline aborts (`M`)

### Checkpoint: Upload/Download Resilience
- Run `go test ./uploader/ ./processnode/ -count=1` and verify backoff/cancel tests pass.

### Phase 4: Scraper Reliability & Minor Cleanups
- Task 10: Mitigate scraper proxy exhaustion (`madouhd.cc`, `hotscopes.net`), `curl(28)` timeout storms, and dead `vod1/vod3.ttbfp2.com` hosts (`M`)
- Task 11: Update Kong `rate-limiting` config keys in `backend/infra/supabase/` to clear deprecation warnings (`XS`)

### Checkpoint: Complete
- All targeted unit tests and builds pass; confirm clean execution on the next completed `ci`, `Watch Live Sync`, and `Chuglii Fleet` runs.

## Risks and Mitigations

| Risk | Impact | Mitigation |
|------|--------|------------|
| Reducing recorder node count lowers capture throughput | Medium | Confirm desired recorder/processor node count with the user before changing fleet defaults or repo vars (`RECORDER_NODES`/`PROCESSOR_NODES`). |
| Aggressive disk cleanup deletes an active worker's temp file | High | Only prune orphaned/expired temp files and cache entries not referenced by in-flight jobs; keep unit tests covering active-job protection. |
| Changing Uploadg/PeeStream backoff too aggressively causes 429 retry storms | Medium | Keep fleet-level host backoff enabled; change only per-job blocking duration / account rotation order and verify existing unit tests. |
| `madouhd.cc` / `fangsung.com` aggressively block GitHub datacenter IPs | Medium | Skip/cool down dead proxy pools quickly and rely on `SCRAPER_PROXY_URL` if configured rather than burning 20s timeouts 574 times per run. |

## Open Questions

- **Fleet sizing / runner concurrency:** Do you want to reduce `recorder_count` (currently 10) to free hosted runner slots for `ci` and `Watch Live Sync`, or keep 10 recorders and accept queued `live-sync`/`ci` delays (or move `live-sync` to a Cloudflare Worker / self-hosted runner)?
- **Uploadg accounts & `SCRAPER_PROXY_URL`:** Are additional Uploadg tokens or a residential/datacenter `SCRAPER_PROXY_URL` available, or should the plan focus purely on code-level cooldowns and graceful skipping?
