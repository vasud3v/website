# Fleet fixes — 2026-12-17 (API logs via tunnels + Actions sweep)

Sweep: `backend/fleet-sweep-1217.{json,log}` (sections: supabase, actions, uploads).

## Problems found (from live tunnel logs + Actions logs + Supabase)

1. **CB affiliate check erroring every minute** (node-2: 32 errs/h):
   `json: cannot unmarshal array into Go struct field AffiliateModel.tags of type string`.
   The cb.xxx onlinerooms API returns `tags` as a JSON array; the struct said `string`,
   so the WHOLE bulk liveness parse failed every tick.
2. **finalize "remove original before replace"** on every node: Windows sharing
   violation (AV/indexer lock) right after the writer closed the file made
   `os.Remove` fail AFTER ffmpeg had already produced a good remux → recording
   discarded, original kept.
3. **Uploadg master uploads 337 failed / 487 OK in 24h**: tus CREATE had no retry,
   hit 422 "Pending resumable upload buffer limit (10 GB)" and 423 "Another
   resumable upload is starting" (one account shared by 5 nodes + processor, no
   per-host semaphore). Origrid/Hxfile failures in the journal are from BEFORE
   their 2026-12-16 retirement — not active.
4. **node-6 dead 3.5h+**: processor.yml self-chain step was
   `if: always() && !cancelled()` — the session watchdog ends each session by
   CANCELLING the job, so the chain never fired; and the node-watchman 24h
   throttle (8 completions) was locked out by yesterday's 19:45–19:54 crash loop
   (9 go-build failures from a bad commit, fixed upstream same hour).
5. Zero-byte "orphans" (7-11/node) and status=recording/is_live=false channels:
   transient churn of the retry cycles — the stuck-recording watchdog
   (10 min grace, 30 min cooldown) and orphan scan already own this class.

## Fixes (backend commit 4030f3f + 5c52646, pushed to chuglii-backend AND node-1..6)

- `internal/internal_affiliate.go`: new `FlexString` (string | array | other) for
  Tags/Countries.
- `channel/channel_file.go`: `removeWithRetry` (2/4/6/8s backoff, sharing-violation
  errors only) at both remove sites in finalize.
- `uploader/uploadg_tus.go`: `tusCreateWithRetry` — 422/423/429 retried, backoff
  5s→2min cap, 4 tries.
- `uploader/concurrency.go`: `Uploadg` gets its own semaphore cap of 2, preserved
  across `SetHostConcurrency*` retunes.
- `.github/workflows/processor.yml`: self-chain now `if: always()` (fires on the
  watchdog's graceful cancel too).
- `workers/node-watchman/src/index.js`: healthy-session throttle bypass — if the
  latest completed run lived ≥ 1h it was a working session, bypass the throttle.
  **Deployed**: wrangler deploy → node-watchman.mewpocketbackend.workers.dev
  (version b8594aaf).

## Verification

- `go build ./...` OK; `go test ./channel/ ./internal/ ./uploader/` all pass.
- node-6: dispatched run 49984764411 (built 5c52646, processing, hb fresh,
  "Schedule · next session" armed).
- All 5 recorder tunnels `/api/health` → 200; all 6 nodes online, heartbeats fresh.

## Notes / next

- Live node-1..5 sessions (started 01:34-01:38Z) still run f18fa13 — the affiliate
  + finalize + Uploadg fixes take effect when they rotate at ~07:20Z (watchman
  re-dispatches with the new HEAD).
- Uploadg 422 is account-level: if bursts still fail after the cap+backoff, the
  account's 10 GB pending buffer needs manual cleanup or a second account.
- node-6 publishes no tunnel by design (processor never records).
- One-off node-1 Init failure (Stop-Process NativeCommandError, run 49721573082)
  left as-is; later runs pass.

## Deploy (same day, ~05:47Z)

Per user request, deployed immediately instead of waiting for the ~07:20Z
rotation: cancelled the in-progress secure-rdp sessions on node-1..5 and
dispatched fresh runs (triggered_by=manual-redeploy, runs 49986111784 /
49986116751 / 49986121909 / 49986127912 / 49986133124). node-6 already ran
the new HEAD (49984764411).

Verified ~05:57Z: all 6 nodes online, fresh heartbeats, new tunnels
(/api/health 200 on all 5 recorders). node-2's fresh log buffer: 2784 lines,
0 errors — the per-minute affiliate error is gone on the new build.
