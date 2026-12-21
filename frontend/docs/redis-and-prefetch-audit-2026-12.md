# Prefetch and Redis audit — 2026-12-09

Follows the live-site performance pass in `performance-audit-2026-10.md`.
Everything below was measured against production, not inferred from code.

---

## 1. Prefetch system

### What runs, and where

| Layer | File | Trigger | Bounded by |
|---|---|---|---|
| Route chunks | `lib/route-chunks.ts` | nav hover/focus, idle on boot | one `import()` per route, deduped by import identity, skipped on constrained links |
| Query data (page N+1) | `lib/prefetch-window.ts` + `hooks/use-continuous-prefetch.ts` | sentinel near the grid's end (`rootMargin: 800px`) | `prefetchAhead: 1` on Browse, one `AbortController` per run, pure state machine prevents refetching a page twice |
| Thumbnails | `hooks/use-preload-recordings.ts`, `lib/preload-sprite.ts` | first screen + lookahead page | one global queue, `MAX_ACTIVE = 16` (2 on constrained links), per-host lanes |
| Video/image previews | `lib/preload-preview.ts` | hover intent only | `MAX_CONCURRENT_PRELOADS = 8`, 20 video / 40 image element caps |
| Detail page | `components/VideoCard.tsx` | card hover/focus | one prefetch per card id |
| Sprite sheets | `hooks/use-hover-preview.ts` | `mouseenter` / `focus` (changed 2026-12-09) | one sheet per hovered card |
| Catalog warmer | `lib/catalog-warmer.ts` | 20 s after first paint, once per 6 h | 1 page, 2 sheets |

### Verified correct

- **Cache-key parity.** Browse prefetches with
  `getListRecordingsQueryKey(params)` and `ensureQueryData` + `staleTime: 5 min`,
  i.e. the exact key the page later reads. The prefetched page is therefore
  reused, not re-requested — the common "prefetch under a different key, page
  refetches anyway" bug is not present.
- **Window reset.** `syncQuery()` re-keys the lookahead when filters/sort/search
  change, so prefetching does not die for a new result set (regression covered by
  `prefetch-window.test.ts`).
- **Cancellation.** A new trigger aborts the in-flight run; `abortRef` is per
  hook instance.
- **Constrained links.** `prefetchRoute`, `startCatalogWarmup`,
  `useContinuousPrefetch` and the preview queue all short-circuit on
  `isConnectionConstrained()`.

### Fixed in this pass

`use-continuous-prefetch.ts` still warmed **4 sprite sheets for the next page and
2 for each far page**, on the assumption (in its comment) that sheets are
"~130 KB each even after the proxy resize". That premise is false: the media
proxy ignores `w=`/`fmt=` and serves the full-size original — measured
180–435 KB per sheet for every requested width (1920/1280/960/640 all returned
byte-identical 180,469 B). Lookahead therefore spent up to ~1.7 MB on media the
user might never hover, competing with the visible grid — the same speculation
removed from the home page. Both limits are now `0`; sprites are hover-only.

---

## 2. Redis

### Topology as deployed

- Redis is reached through the HTTPS bridge at `redis.chuglii.in`
  (`lib/redis.ts` → `createHttpRedis`), not a TCP socket. Health endpoint:
  `?health=true` → `{ok:true, ping:"PONG", latency_ms:0, keys:54, reconnects:0}`.
- The only Redis client in the repo is **`artifacts/api-server`** (the Express
  monolith). Its features are: response cache (`api:v2:*`), tag invalidation,
  hot rankings (`hot:*`), suggestions, view buffer (`views:*`), activity streams
  and the rate limiter.
- Production `/api/*` is served by `artifacts/video-archive/public/_worker.js`
  on Cloudflare Pages. Probe: `GET /api/health`, `/api/hot/recordings`,
  `/api/versions` → **404 from the worker**; `VITE_API_URL` is unset and the
  built bundle contains no external API host, so the SPA only ever calls
  same-origin `/api`.

### What is actually in Redis (measured)

| Key pattern | Count | TTL | Notes |
|---|---|---|---|
| `views:base:v1:{id}` | 50 | none | PG viewer-count anchor, small values |
| `hot:rec:v1` (ZSET) | 200 members | ~17.5 days left of 30 | last bumped ≈ 12.5 days ago |
| `hot:rec:v1:meta`, `hot:perf:v1`, `hot:perf:v1:meta` | 4 keys | ~17.5 days | ranking payloads |
| `api:v2:*` (response cache) | **0** | — | never populated |
| `suggest:*`, `views:pend:*`, `views:changed:v1` | **0** | — | buffer drained / never used |

The bridge's command allowlist covers every command the api-server issues
(checked the call sites: `get/set/setex/setnx/del/expire/ttl/incr/decrby/scan/
dbsize/smembers/sadd/hexists/hget/hmget/hset/zadd/zincrby/zrange/zrevrange/
zcard/zrem/xadd/xtrim/xgroup/xreadgroup/xack`); `zrevrange … WITHSCORES` and
`hget` answer correctly. Only commands the code never uses (`type`, `hlen`) are
refused.

### Conclusion

Redis is **healthy but off the hot path**. The "memory → Redis → CDN" three-layer
cache in `scaling-plan.md` is not what serves traffic today: production is
Cloudflare's edge cache (enabled 2026-12-09) in front of self-hosted Supabase.
Two consequences worth knowing:

1. **Writes still amplify.** `POST /api/recordings/:id/view` in the worker calls
   the `increment_viewer_count` RPC straight into Postgres on every play. That is
   exactly the per-view write burst the Redis view buffer was built to coalesce —
   but the buffer lives in code that is not deployed.
2. **Hot rankings will silently vanish.** `hot:rec:v1` expires in ~17 days and
   nothing in production bumps or rebuilds it (`/api/hot/*` is not routed).

## Decision (implemented 2026-12-09)

**Redis stays out of the edge read path, and the per-play write no longer blocks.**

1. **No Cloudflare → Redis call.** A plain HTTPS command against the bridge took
   **0.84–3.4 s** and the bridge's isolate restarted mid-audit. Putting that on an
   edge read path would trade a cache hit for a slower, less reliable hop.
   The edge cache in `caches.default` is the caching layer production actually
   runs, and it needs no external dependency.

2. **Hot rankings are retired, not resurrected.** Nothing in the worker routes
   `/api/hot/*`, and no deployed client calls it. Rebuilding them would mean
   re-adding a Redis client to the edge for a feature nobody serves. `hot:*`
   will expire on its own in ~17 days; treat Redis as unused infra until there
   is a concrete product need.

3. **The view write is now off the request path.** This is the real cost the
   Redis view buffer was built to absorb, solved in the place that actually
   runs: `POST /api/recordings/:id/view` validates the id, answers
   `{recorded:true}` immediately, and runs `recordRecordingView()` in
   `ctx.waitUntil`. The SPA calls `trackView()` without awaiting it, dedupes per
   session, and never reads the returned count (the number on the page comes
   from `GET /api/recordings/:id`), so nothing observable changes except that
   the player stops waiting.
   Measured against production before the change: **1.86 s / 5.07 s / 1.86 s**
   for three POSTs.

If hot rankings or a view buffer are wanted later, the shape to use is: worker
route + short `caches.default` TTL for reads, and a Cron-Trigger drain for
writes — not a synchronous Redis hop inside a user request.
