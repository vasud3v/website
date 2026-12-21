# chuglii.in Performance Deep-Dive — 2026-12-13

## Diagnosis (measured, not guessed)
- Frontend bundle: already excellent (route-splitting, prefetch, skeletons, brotli,
  SW). NOT the bottleneck.
- Home page cold visit: **64 image requests, all full-size JPEGs, LCP 4.6 s**.
- Root cause: `/api/media` thumbnails are 1280x720 JPEGs (~60 KB each). The
  deployed worker *has* `cf.image` resize/webp code, but the account's **free
  Image Transformations quota (5,000 unique transformations/month) is exhausted**
  (verified live: `https://chuglii.in/cdn-cgi/image/...` → `ERROR 9422: Free
  unique transformations by account has been exhausted`). A 24k-recording
  catalog can never fit in 5k/month — the quota is structurally hopeless.
- Aggravator: after quota exhaustion every cold miss fetched upstream **twice**
  (cf.image try → 429 → plain retry). Doubled origin latency on every miss.

## Fixes shipped
1. **Worker double-fetch kill** (commit a00181d, deployed via CI, smoke tests
   green): isolate-level `MEDIA_RESIZE_QUOTA_DEAD` flag trips on
   `Cf-Resized: err=9422` and skips the doomed transform attempt. Self-healing
   when quota resets or plan upgrades.
2. **chuglii-thumb-warmer** Worker deployed
   (https://chuglii-thumb-warmer.maskmails.workers.dev, cron */15, source in
   `backend/workers/chuglii-thumb-warmer/`): queries the 24 newest recordings
   from Supabase and fetches each through the exact browser URL
   (`/api/media?url=…&w=640&fmt=webp&_mv=2`) so first human hits are edge HITs
   (~0.4 s instead of 2-3 s). Verified live: newest thumb already HIT.

## Remaining recommendations (need user action / money)
1. **Dashboard toggle (free, 1 min):** Caching → Tiered Cache → Smart. The
   warmer warms one PoP; tiered cache spreads it to all PoPs. API returned
   "not available for your plan type" so it must be toggled in the dashboard.
2. **$5/mo Cloudflare Images Paid (biggest remaining win):** the worker's
   resize/webp code starts working instantly → every thumbnail drops from
   ~60 KB JPEG to ~15-20 KB webp (≈4x fewer bytes), also fixes sprites
   (250-318 KB → ~150 KB). 100k unique transformations/month included.
3. **Free long-term path:** resize thumbnails at ingest time (the cam-catalog
   ingester is NOT in this machine's repos — needs locating) and/or a one-time
   migration of existing 24k thumbs into R2 (free egress) as 640px webp.
4. API JSON routes are edge-cached (60 s + SWR); cold list ~1.7-2.1 s, warm
   0.4-0.5 s — acceptable, no change needed.

## Redis / cache / prefetch audit (2026-12-13, later same day)
- **Redis (HTTPS bridge → self-hosted)**: healthy — PONG, 0–1 ms, 54 keys,
  0 reconnects. Contents: 50 view-buffer anchors (all drained) + 2 hot-ranking
  zsets (200/181 members). Bridge allowlists commands (keys/hgetall/type
  blocked) and the client has a proper circuit breaker.
- **FIX shipped (commit 697f64b)**: `views:base:v1:*` anchors had no TTL →
  unbounded key growth (1/viewed recording, up to ~24k). Added 7-day sliding
  TTL at all 5 anchor write sites; flush re-anchors from PG so no increment
  can be lost. api-server typecheck + all 233 tests pass.
- **Architecture note**: production (chuglii.in) is the Cloudflare Pages
  worker — it records views via PG RPC and does NOT use Redis or serve
  /api/hot/*. Redis + Express api-server (memory LRU + tag invalidation +
  invalidation epochs + pub/sub cross-instance invalidation) are the secondary
  layer, only active where the api-server is deployed (no deploy workflow in
  CI — Render/manual).
- **Edge cache verified live**: HIT/STALE/SWR working (STALE → bg refresh →
  HIT), narrow session-cookie bypass, bypass list for media/player/resolve,
  per-route TTLs (recordings 60s+180s SWR, stats 120s, tags/performers 300s).
  Cache rules exist for /api/media + sw.js (respect origin).
- **Service worker verified live**: registered, controlling, vault-images-v7
  + vault-api-v3 caches both active; API SWR 15 min client-side (consistent
  with edge), excludes user/admin/auth + cross-origin media; offline fallback
  serves last-good snapshot.
- **Prefetch systems verified coherent**: route-chunks (connection-aware,
  deduped, longest-prefix), PredictivePrefetch (idle /browse + /video),
  continuous page prefetch window (high-water resets on query change),
  catalog-warmer (bounded 1 page/8 sprites, 20 s after paint, single paced
  queue), preload-preview (8-slot global cap, canceled on route change).
- Dead reference: /api/hot/recordings + /api/hot/performers 404 in production
  but nothing calls them (query-client allowlist only) — cosmetic.
- Observation: users carrying sb-*/session cookies bypass the edge cache for
  all /api GETs (conservative). Supabase auth is localStorage-based, so impact
  is small today.

## FREE thumbnail fix shipped (same day, later) — no R2, no paid plan
Pixhost auto-generates a ~420px JPEG thumb for every hosted image at
`t<N>.pixhost.to/thumbs/<folder>/<file>`. The media proxy now swaps to it for
thumbnail-intent requests (`w=`/`fmt=` present, filename contains `-thumb.`;
sprites keep full res). Measured: 12–16 KB vs 38–76 KB per thumbnail (~4–5×
smaller), zero Transformations quota, zero wasm CPU, zero cost.
- Commits: e7f5462 (swap + MEDIA_TRANSFORM_VERSION 2→3), 4504c10 (fix: swap
  must not be gated on MEDIA_RESIZE_QUOTA_DEAD — that isolate flag flips on
  the first failed cf.image attempt and was disabling the swap everywhere).
- Warmer redeployed to warm the `_mv=3` URLs.
- Gotcha learned: purge_cache accepts only 30 URLs per request (batch them);
  and never deploy the warmer before the Pages worker when both change the
  same cache keys — the warmer will cache pre-change bytes under the new keys.
- End-to-end (SW image cache after fix): 28 thumbs, 589 KB total, avg 21 KB
  (was ~48–60 KB each; a comparable load was ~3.5 MB).
- E2E smoke had two false failures: packages.microsoft.com 403 during
  Chromium install (infra flake, rerun passed).

## FREE sprite fix shipped (same day) — no R2, no paid plan
The cam DVR nodes upload 2560×1440 4×4 sprite sheets (250–390 KB) to pixhost.
New GitHub Action `Sprite Shrink` in `iamoxyg3nnn-cloud/chuglii-scraper`
(commit ad7b102, cron */30, source `scraper/sprite_shrink.py`): re-encodes
each sprite once to 1600px qscale 7 (~82–174 KB, tiles shown animated at
~300px cards so quality loss is invisible), uploads to pixhost's ANONYMOUS
API (https://api.pixhost.to/images — the same keyless endpoint the Go DVR
uploader uses; NSFW uploads leave img_url empty → derive the CDN URL from
th_url t<N>/thumbs/ → img<N>/images/), and points recordings.sprite_url at
the small variant with the original kept in sprite_mirrors as "PixhostFull".
Processed marker: only DVR-named *-mp4-sprite.jpg files are picked, so
re-uploads (sprite_s_<id>.jpg) are never re-processed.
Per run: 8 newest (covers the daily ingest flood) + 8 oldest (slow 24k
backfill ≈ 9 weeks). First CI run: 16/16 shrunk, 0 failures.
Measured sprite via proxy after rewrite: 135 KB (was 329 KB for that sheet).

## Deployment state (all surfaces, 2026-12-13 ~20:45 UTC)
- Cloudflare Pages: c15dc8b live (thumb swap + frontend prefers
  sprite_mirrors.SpriteSmall). Deploy ✅ Quality Gate ✅ E2E ✅.
- Workers: chuglii-thumb-warmer live (cron */15, _mv=3 URLs);
  chuglii-probe diagnostic worker deleted from the account.
- chuglii-scraper: Sprite Shrink workflow live on cron */30 (0413879) with
  clobber-resilience: 4h age filter, conditional PATCH (sprite_url eq
  original), SpriteSmall stored in mirrors and re-asserted without re-upload
  when a fleet writer reverts sprite_url (fleet metadata passes DO revert
  rows — measured). 21 rows shrunk and climbing ~384/day.
- api-server (Redis view-anchor TTL fix, 697f64b): committed and pushed;
  NO CI deploy path exists for it — it ships only when the Render service
  (manual) next deploys. Secondary path only.
- Zone cache rules (/api/media, /sw.js): enabled.
- Still manual/free: Smart Tiered Cache toggle in the CF dashboard.
- Note: local Windows vitest run broke with an esbuild/OneDrive "Access is
  denied" error — environmental only; CI (Ubuntu) Quality Gate passes.

## Supabase self-host split-brain fixed (same day, ~20:45 UTC)
Log review of 5 runs per repo (chuglii-supabase + legacy Supabase-Actions):
- PROBLEM 1 — split-brain: the legacy Supabase-Actions repo still had live
  sessions (its last run 19:33–20:24) while the new chuglii-supabase repo ran
  its own — two runner VMs answered supabase.chuglii.in through the same
  tunnel token, so the origin flapped between two DIFFERENT Postgres
  instances (Redis ready_since changed 18:57 → 20:23 → 20:24). Writes since
  19:33 split between the two VMs; the legacy VM's share is lost (no merge
  possible) — contained to ~50 min.
  FIX: legacy supabase-host.yml workflow DISABLED, its live session
  cancelled, node-watchman + workflow-watchman REDEPLOYED from current source
  (the deployed watchmen were stale and still dispatched the legacy repo).
- PROBLEM 2 — duplicate dispatches: BOTH watchmen had chuglii-supabase in
  their configs → duplicate queued runs ~2 min apart (the cancelled-run churn
  in the runs list). FIX: workflow-watchman no longer watches it;
  node-watchman (30s grace + duplicate-queue purge) is the single owner;
  source committed in backend repo.
- The Supabase-Actions session logs themselves were clean (no hard errors);
  the long chuglii-supabase run ended with a verified 196 MB state save.
- Verified after fix: no new legacy runs, live session untouched, origin
  stable (ready_since constant across 3 checks / 30 s).

## Recommendation same-performer bug fixed (same day, ~21:30 UTC)
VideoDetail's "Recommendations" rail returned 12/12 rows from ONE performer
for prolific performers (measured: a hayleex video → 12× hayleex).
Root cause: both ranking RPCs (get_recommended_recordings 029,
get_related_recordings 028) truncate the scored pool with LIMIT limit_n*3
BEFORE the worker's maxPerPerformer:2 diversity cap sees rows; same-performer
similarity (+2.4) + shared-tag/duration bonuses rank the performer's whole
catalogue first, so the truncated pool is single-performer and the worker's
cap backfills from that same overflow.
FIX: migration 031-recommendation-performer-pool-cap.sql — row_number()
partition by lower(username) capped at 6 in both functions' final SELECT.
Applied to prod via scripts/apply-migration-http.mjs. Verified live:
hayleex video now returns 8 distinct performers (was 1) with hayleex still
ranked first (similarity preserved); related endpoint 10 distinct. Note: the
"More from performer" rail on the detail page is same-performer BY DESIGN
(?same_performer=1) — that one is intentional.
Committed 5455bd6 (migration file only — Pages deploy correctly skipped, no
SPA change; Quality Gate ✅ E2E ✅).
TUNING applied on top (9ca4364, re-applied to prod): pool cap 6 → 4 and
same-performer weight 2.4 → 1.8 — narrows the score gap (hayleex 4.69 vs
next 2.97, was 5.29) while the performer's two best matches still lead.
Live after tuning: recommendations 8 distinct performers, related 10.

## Measured baseline after fixes
- HTML TTFB 0.47 s; warm asset 0.47 s; newest-thumb first request 0.41 s (HIT).
- Image bytes unchanged until Images Paid or ingest-time resize lands.
