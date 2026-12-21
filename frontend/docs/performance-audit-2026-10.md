# Performance audit and rollout guide — 2026-10-29

## Scope and verification level

This review covers the checked-in TypeScript API routes and Supabase migrations in
`recording-archive`, plus the relevant database/query patterns in `node-1`.
It is a source/schema review, not a measurement of the live service. No production
database query plan, Vercel trace, Redis dashboard, or load-test result was available
during this change. Treat the improvements below as targeted, testable optimizations;
do not infer a numeric speedup until production measurements confirm it.

## Current request path

- Vite SPA and static chunks are served by Vercel CDN; the existing `vercel.json`
  gives fingerprinted assets long immutable cache headers.
- The public API is built from `artifacts/api-server/src` into `api/index.mjs`
  during Vercel build. Source edits are the source of truth; do not hand-edit the
  generated 3 MB bundle.
- Heavy media proxying already uses the separate `api/media.mjs` function.
- The API already has response caching with stale serving/in-flight deduplication,
  route cache tags, a Redis bridge/fallback, rate limiting, and Redis hot/suggestion
  caches. Keep these paths; the goal is to reduce origin/database work on cache
  misses, not add another redundant cache layer.
- `recordings_with_links` is a left-join + JSON aggregation view that also includes
  recordings with no upload rows. Several playable-recording endpoints filtered it
  with `links IS NOT NULL`, making the database build the broader grouped view
  before discarding unplayable rows.

## Changes in this branch

### 1. Add a narrower playable-recording view

Migration `020-fast-linked-recordings-and-hot-path-indexes.sql` adds
`public.linked_recordings`, which uses an indexed `LATERAL` lookup to aggregate
links for each candidate recording instead of grouping the entire recording/link
join up front. It excludes recordings without a non-null host link and preserves
the existing `recordings_with_links` view for history/recommendation metadata
lookups that intentionally do not require a playable link. For timestamp-ordered
pages, this shape should let PostgreSQL stop after the requested page when the
planner can use the matching recording index; confirm that with `EXPLAIN (ANALYZE,
BUFFERS)` in the target database before claiming a measured win.

The public list, suggestions, performer, stats, tags, and hot-recording paths are
updated to use the narrower view and no longer need a repeated
`.not("links", "is", "null")` predicate. The new view is granted to the same read
roles as the existing view and is marked `security_invoker = true`.

### 2. Index the observed filter/sort paths

The migration adds candidate indexes for:

- recording feeds sorted by timestamp, popularity/viewers, or filesize;
- performer, gender and resolution filters paired with timestamp sorting;
- history, saves, watch-later and collection reads ordered by user and recency;
- collection items ordered by playlist position;
- request queues, comment feeds, comment likes and reaction counts.

The worker claim-queue index is maintained in the companion `node-1` migration `20261029000000_optimize_channel_assignment_claims.sql` so schema ownership stays with the worker repository.

Most are ordinary B-tree indexes; the existing trigram search indexes from migration
017 remain in place. No existing index is dropped, and no application data is
deleted. Additional indexes increase storage and write cost; check usage stats after
a representative workload before adding more.

### 3. Move dashboard and interaction aggregation into Postgres

The new `get_admin_stats()` RPC returns a single row with user, recording, performer
and request-status totals. The admin route calls it first; if the new RPC is absent
or the role is not allowed to execute it, the old aggregation path remains as a
compatibility fallback. When the migration is applied with the service-role API
credential configured, the normal dashboard request avoids fetching every request
row and every linked recording username into a serverless function.

The existing stats/tag/performer RPCs are also redirected to `linked_recordings`.
Their response columns are kept unchanged. New `get_reaction_counts()` and
`get_comment_like_stats()` RPCs aggregate interactions in Postgres instead of
transferring each reaction or comment-like row to the API. `get_comment_feed()`
sorts and paginates explicitly paged comment requests in Postgres, returning the
page's like counts, caller-session state and total count. Unpaginated comment
requests keep their previous `fetchAll()` behavior so PostgREST's max-row cap
cannot silently truncate the response.

The new `get_user_history_stats()` RPC also calculates watch totals, completion,
average progress, top performers and day/hour buckets in Postgres, avoiding an
unbounded watch-history transfer (and the existing REST query's default row cap).
It uses a safe metadata parser and runs as security-invoker so the existing
user-scoped RLS rules still apply. The API keeps a fallback for pre-migration
deployments.

### 4. Make feed ordering stable

The recording and performer lists now include the recording ID as a final ordering
tie-breaker. This avoids rows with identical timestamps/viewer counts moving between
pages unpredictably, and lets the corresponding compound indexes satisfy the exact
sort order when the planner chooses them.

### 5. Use shared response Redis on long-lived API hosts

The cache runtime selector previously returned the Vercel condition rather than
its inverse, which disabled shared response-cache invalidation on non-Vercel hosts
despite the code comments promising shared Redis on Render. It now uses shared
response Redis on long-lived/non-Vercel hosts and keeps Vercel's response cache
local unless explicitly overridden. Feature state (buffered views, activity,
hot rankings and suggestions) continues to use the separate feature Redis accessor.

### 6. Keep build/test evidence visible

The branch adds a GitHub Actions quality workflow to run workspace/API typechecks,
API and SPA tests, Vercel serverless builds, and the frontend production build on a
pull request. It also aligns the workflow with current Node 24-compatible action
releases. This tests the checked-in source and regenerates the function bundle
inside CI; it does not deploy to production.

## Safe rollout sequence

1. Take a fresh database backup and verify that it can be restored before changing
   production schema.
2. Review migration 020 against the live schema, especially the types of
   `recordings.id`, `upload_links.recording_id`, `recordings.timestamp`,
   `upload_links.host` and `upload_links.url`, and review the `node-1` claim-index
   migration against the actual `channel_assignments` columns. Do not use the
   bootstrap file as a substitute for inspecting a populated database.
3. On a large or busy production database, plan index creation for a quiet period:
   ordinary `CREATE INDEX` can delay writes while it builds. For large tables, a
   DBA can copy the index statements, run their `CREATE INDEX CONCURRENTLY` variants
   one at a time outside a transaction, then apply the migration; its
   `IF NOT EXISTS` clauses will skip indexes already built. Do not mark the migration
   applied until the view and RPC definitions have also been installed.
4. Apply migration 020 and the worker claim-index migration in their respective
   repositories; confirm the new view/RPCs and index exist. Allow PostgREST's schema
   cache notification/reload to complete.
5. Deploy the API code only after the migration is available. A rolling deployment
   before the new view/RPC exists will create avoidable errors.
6. Smoke-test catalog page 1 and a later page, search, performers, tags, stats, hot
   recordings, and admin stats. Confirm cache warm/invalidation and worker uploads
   still behave as expected.
7. Compare origin p50/p95/p99 latency and 5xx rate, Vercel function duration/memory,
   Supabase/Postgres CPU and active connections, Redis bridge latency/error rate, and
   cache hit/stale-serve rates before and after. Keep or revert the code based on
   measurements, not assumptions.

## Post-deployment validation SQL

Run these read-only checks after migration 020 has been applied:

```sql
-- Verify the view and RPC signatures are visible.
SELECT table_schema, table_name
FROM information_schema.views
WHERE table_schema = 'public'
  AND table_name IN ('recordings_with_links', 'linked_recordings', 'channel_statistics');

SELECT p.proname, pg_get_function_identity_arguments(p.oid) AS arguments,
       pg_get_function_result(p.oid) AS result
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname IN (
    'get_site_stats', 'get_tag_counts', 'get_performer_stats', 'get_admin_stats'
  )
ORDER BY p.proname;

-- Use representative values and run ANALYZE only in a safe window:
EXPLAIN (ANALYZE, BUFFERS)
SELECT id, username, filename, "timestamp", viewers
FROM public.linked_recordings
ORDER BY "timestamp" DESC NULLS LAST, id DESC
LIMIT 24;

-- A useful plan will normally have a Limit above an ordered recording index
-- scan and per-row link lookups, not a full-catalog GroupAggregate followed by
-- a sort. The chosen plan depends on row counts, stats, and data distribution.

-- Inspect newly added index usage after representative traffic has passed.
SELECT indexrelname, idx_scan, idx_tup_read, idx_tup_fetch,
       pg_size_pretty(pg_relation_size(indexrelid)) AS index_size
FROM pg_stat_user_indexes
WHERE schemaname = 'public'
  AND indexrelname IN (
    'recordings_timestamp_id_desc_idx',
    'recordings_timestamp_id_asc_idx',
    'recordings_filesize_id_desc_idx',
    'recordings_username_timestamp_id_desc_idx',
    'recordings_gender_timestamp_id_desc_idx',
    'recordings_viewers_id_desc_idx',
    'recordings_gender_viewers_id_desc_idx',
    'recordings_resolution_timestamp_id_desc_idx',
    'watch_history_user_watched_at_desc_idx',
    'watch_history_user_text_watched_at_desc_idx',
    'saved_videos_user_saved_at_desc_idx',
    'watch_later_user_added_at_asc_idx',
    'user_collections_user_created_at_desc_idx',
    'user_collections_created_at_desc_idx',
    'user_collection_items_collection_position_idx',
    'user_profiles_created_at_desc_idx',
    'requests_user_created_at_desc_idx',
    'requests_status_created_at_desc_idx',
    'comments_recording_created_at_desc_idx',
    'comment_likes_comment_session_idx',
    'reactions_recording_type_idx'
  )
ORDER BY idx_scan ASC, indexrelname;
```

`EXPLAIN ANALYZE` executes the selected query. Use it carefully on a large live
catalog; run the query during low traffic and stop if it creates material load.
Index scans may remain low until the relevant endpoint is exercised, so do not
drop an index based on an empty counter immediately after deployment.

## Known follow-up candidates (not changed blindly)

- Exact catalog counts can become expensive at very large row counts. Changing them
  to approximate counts would affect the API contract/UI, so benchmark first and
  consider an explicitly-labelled estimate or a cached count RPC.
- Related/recommendation endpoints issue several sequential queries; a single purpose-
  built RPC could reduce round trips, but it should only be introduced with fixtures
  that prove its ranking semantics match the existing behavior.
- `fetchAll()` remains a fallback for stats, tags and performer aggregation, and is
  still used by some admin/reactions paths. Once production schema confirms the RPCs
  are consistently deployed, decide which fallbacks are worth retaining.
- A cache cannot make a slow uncached query safe at arbitrary concurrency. Test with
  realistic read/write mix and cache-cold bursts before making any claim about
  millions of concurrent users.

---

# Follow-up pass — 2026-12-09 (live-site measurements)

## What was actually slow (measured against https://chuglii.in)

A cold browser load of the home page transferred **3.85 MB** and kept pulling
media for ~10 s after first paint. Resource timing showed the cause:
**~12 sprite sheets at 170–435 KB each** (the media proxy does not resize, so
every `w=`/`fmt=` on `/api/media` is a no-op) were fetched in parallel with the
visible thumbnails. Timeline: FCP 2.1 s, DOMContentLoaded 4.1 s, and 4–10 s
per sprite.

The API was the second cause. Every handler already sets
`Cache-Control: public, s-maxage=…`, but Cloudflare Pages does **not** edge-cache
responses produced by `public/_worker.js`, so `cf-cache-status` stayed
`DYNAMIC`. Each of the six catalogue calls on the home page was a live round
trip to the self-hosted Supabase origin (measured 1.3–3.3 s each; even
`select=id&limit=1` took 0.6–1.2 s). The service worker then made it worse by
using *network-first* for those JSON requests, so repeat visits also blocked on
the origin.

## Changes

1. `src/hooks/use-hover-preview.ts` — sprite sheets are warmed on pointer
   intent (`mouseenter`/`focus`), not by an `IntersectionObserver` that preloaded
   a full-size sheet for every card within 400 px of the viewport. This removes
   ~3 MB of speculative downloads from first paint.
2. `src/hooks/use-preload-recordings.ts`, `src/lib/catalog-warmer.ts` — no
   longer speculatively warm sprite sheets (thumbnails only). Sprites render
   only on hover.
3. `public/_worker.js` — `handleApiEdgeCached()` stores public GET JSON in
   `caches.default` using the handler's own `s-maxage`, and serves stale copies
   immediately while revalidating in the background. Requests carrying
   `Authorization` (or a Supabase/session cookie) and media/stream paths bypass
   it; the handler's original `Cache-Control` is restored for the browser.
   `/api/premium/config` now sets a shared-cache TTL too.
4. `public/sw.js` — public API JSON switched from network-first to
   stale-while-revalidate (15 min), so navigation paints from disk instead of
   waiting on the origin. Sensitive paths stay uncached.
5. `index.html` — Google Fonts sheet is non-blocking and trimmed to the two
   families the UI renders (`Inter` 400/600, `Montserrat Alternates` 400/700).
   `Montserrat` and the unused weights were removed.

## Verification

- `tsc -p tsconfig.json --noEmit` — clean.
- `node --check` on `_worker.js` and `sw.js` — clean.
- Edge-cache behaviour exercised with a Node harness against the real worker
  module (miss → hit with zero origin calls, auth bypass, stale-then-revalidate).
- Service-worker cache behaviour exercised with a `node:vm` harness (fresh entry
  served from disk, private/no-store never stored, sensitive paths bypassed,
  stale-offline rejected). `service-worker-api-cache.test.ts` updated to match.
- The full `vite build` could not run on the local Windows/OneDrive checkout
  (`esbuild` fails to load `vite.config.ts` before any source is read — a
  pre-existing environment issue); CI builds on Ubuntu.

## Media resizing — 2026-12-09

`/api/media` accepted `w=` and `fmt=` since the beginning and silently ignored
both, so the browser downloaded originals and scaled them down with CSS. Origin
sizes measured on production:

| Asset | Origin | Served before | Served now |
|---|---|---|---|
| Card thumbnail | 1280×720 JPEG, 38,645 B | same bytes | **640×360 webp, 18,248 B (−53%)** |
| Sprite sheet | 2560×1440 JPEG, 318,091 B | same bytes | **1920×1080 webp, 234,306 B (−26%)** |
| Animated preview | webp | same bytes | unchanged (animation preserved) |

The zone already has Image Resizing enabled (`cf-resized: internal=ok`), so the
worker now passes `cf.image` on the upstream fetch: `width` clamped to 64–2048
with `fit: scale-down` (never enlarges), `format` limited to webp/avif/jpeg/png.
Excluded by design: streams/playlists (Range semantics), AES-encrypted
91dasj/911tanhua covers (undecodable), animated previews (`-preview.webp`,
`.gif`), and SVG. A failed resize fetch falls back to the untouched original.

Two operational notes:

- **`MEDIA_RESIZE=0`** in the Pages environment disables the transform with no
  code change. Image Resizing is billed per unique transformation per month.
- Proxied image URLs carry `_mv=<n>` (`MEDIA_TRANSFORM_VERSION` in
  `src/lib/proxy-url.ts`). Media is cached `immutable` for a year at the edge and
  in the browser, so changing what a transform returns requires bumping that
  version — otherwise existing URLs keep serving the old bytes.
