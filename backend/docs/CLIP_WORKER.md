# Clip worker (`cmd/clipworker`)

`cmd/clipworker` drains `public.clip_jobs` and processes the requested
`public.clips` rows:

1. Claims one job via `public.claim_clip_job(worker)`.
2. Loads the clip row.
3. Loads the source recording's playback links (`public.upload_links`).
4. Cuts `start_sec` → `duration_sec` from the first available source URL using
   the shared `cutClip` encoder (`backend/processnode/clip_cut.go`). Composite
   `kind=showreel` clips are cut segment-by-segment from `clips.segments` and
   concatenated into one MP4 (`backend/processnode/showreel_cut.go`).
5. Uploads the clip MP4 to the existing mirror set and the poster JPEG to
   MewPocket/Catbox.
6. Marks the clip `ready`, completes the job, or requeues with backoff.

Failed attempts requeue while `attempts < max_attempts`; after the last
attempt the clip and job are marked `failed`.

## Run

```sh
go build -o clipworker ./cmd/clipworker
```

Environment:

| Variable | Default | Purpose |
| --- | --- | --- |
| `SUPABASE_URL` | required | Supabase REST base URL |
| `SUPABASE_SERVICE_ROLE_KEY` | required | service-role key for `clips`, `clip_jobs`, and `claim_clip_job` |
| `CLIP_WORKER_ID` | `HOSTNAME-pid` | value written to `clip_jobs.locked_by` |
| `CLIP_WORKER_POLL_SECONDS` | `10` | idle poll interval |
| `CLIP_WORKER_ONCE` | unset | set to `1` to process one job then exit |

The migrations `frontend/supabase/migrations/036-clips-and-jobs.sql`,
`037-clips-phase2.sql`, `038-showreel-segments.sql`,
`039-user-clips.sql`, `040-clip-reports.sql`, `041-clip-views.sql`, and
`042-clip-views-dedup-trending.sql` must be applied before running the worker.

## Phase 2: multi-clip generation and backfill

After a recording is processed, `maybeGeneratePerformerHighlight` scores up to
`highlightMomentsPerRecord` (3) non-overlapping 15s moments. The best moment
keeps the legacy `performer_highlights` spotlight flow (`kind=auto_highlight`);
the remaining non-overlapping moments are saved as `kind=auto_moment` rows in
`public.clips`. Once the recording's playback links are persisted, `worker.go`
enqueues `clip_jobs` for those queued rows so `clipworker` cuts and uploads
them asynchronously.

Existing recordings can be backfilled from their stored playback links:

```sh
go run ./cmd/backfillclips [-username NAME] [-limit N] [-moments 3] [-analyze] [-force] [-dry-run]
```

By default the backfill scores from the compact `recording_engagement` buckets
captured during processing. Pass `-analyze` to sample remote motion/audio from
the first available mirror when engagement is missing (slower). Each created
`auto_moment` clip is queued immediately for `cmd/clipworker`. Run
`cmd/clipworker` afterwards to process the queue.

The performer profile fetches ready clips for the gallery directly from the
public RLS-protected `public.clips` PostgREST endpoint and keeps
`public.performer_highlights` as the featured spotlight pointer.

## Phase 3: comment timecodes and showreels

Comments support `m:ss`, `mm:ss`, and `h:mm:ss` timestamps. On the video page
each valid timestamp (within the recording duration) is a clickable chip that
seeks the player via `/video/:id?t=<sec>`, and a "Moments from comments" strip
ranks clustered timestamped comments by likes.

To build comment-driven showreels for existing recordings:

```sh
go run ./cmd/commentshowreel [-username NAME] [-recording UUID] [-limit N] \
    [-min-segments 2] [-max-segments 10] [-segment-seconds 10] \
    [-force] [-dry-run]
```

The command extracts timestamped comments, weights mentions by likes, clusters
nearby timestamps, picks non-overlapping windows in chronological order up to
`-max-segments` / 120 seconds total, and stores the windows in
`clips.segments` on one `kind=showreel`, `source=comments` clip per recording.
Each new or `-force`-rebuilt showreel is queued as a `clip_jobs` row; run
`cmd/clipworker` to cut and concatenate the segments into the final MP4. The
performer gallery shows `showreel` clips alongside other ready clips. Requires
migration `038-showreel-segments.sql`.

## Phase 4: user clipmaker and My Clips

Signed-in viewers can cut a 5–120 second range from any recording. The
clipmaker dialog on `/video/:id` (prefilled from the current `?t=` marker when
present) submits to `POST /api/user/clips`; the authenticated API validates the
recording exists, the range fits the recording duration, and per-user limits
hold (5 queued/processing clips, 50 clips per 24h). It inserts one
`kind=user_clip`, `source=user`, `status=queued` row with `owner_id` set and
one matching `public.clip_jobs` row. The existing worker path cuts it with
`cutClip` and publishes it like any other clip; once ready it is also visible
in the performer's gallery through the public RLS policy.

API surface (all require `Authorization: Bearer <supabase access token>`):

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/api/user/clips` | Body `{ recording_id, start_sec, duration_sec }` (or `end_sec` instead of `duration_sec`). Returns `201 { clip }`. |
| `GET` | `/api/user/clips` | Lists the caller's non-deleted user clips newest first, enriched with recording metadata. |
| `DELETE` | `/api/user/clips/:id` | Soft-deletes an owned clip (`deleted_at`) and removes its `clip_jobs` row. Non-owners get `404`. |

The frontend exposes the clipmaker button on video pages and a protected
`/my-clips` page (linked from the user menu) that polls while jobs are queued
or processing, plays ready clips with mirror fallback, and deletes owned clips.

Migration `039-user-clips.sql` adds the owner listing index and replaces the
table-wide `anon`/`authenticated` SELECT grant on `public.clips` with the
public gallery columns only, so `owner_id` and worker `error` text stay private
while the public ready-clip gallery keeps working. User-scoped writes and reads
go through the API's service-role client with explicit `owner_id` filters.

## Phase 5: clip reporting and moderation

Public clip cards open a player with a **Report** action. Signed-in viewers
choose a reason (`privacy`, `consent`, `minors`, `copyright`, `impersonation`,
`harassment`, `spam`, or `other`, with details required for `other` and capped
at 2000 characters) and submit once per clip. Anonymous viewers are offered
sign-in or the existing `/content-removal` form. Migration
`040-clip-reports.sql` adds `public.clip_reports` (service-role only, with a
unique `(clip_id, reporter_id)` index and `pending` / `reviewing` / `resolved` /
`dismissed` statuses).

API surface:

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `POST` | `/api/clips/:id/report` | signed-in user | Report a ready, non-deleted clip. Rate limited (15/min, burst 4). Returns `201 { report }`; duplicate reports return `409`. |
| `GET` | `/api/admin/clip-reports` | admin | List reports newest first. Query: `status=all\|pending\|reviewing\|resolved\|dismissed` (default `pending`), `limit` 1–100. Enriched with the clip, its report counts, and recording metadata. |
| `PATCH` | `/api/admin/clip-reports/:id` | admin | Body `{ status: "reviewing"\|"resolved"\|"dismissed", admin_notes? }`; records `reviewed_at` / `reviewed_by`. |
| `GET` | `/api/admin/clips` | admin | Browse clips with `kind`, `status`, `hidden=1\|0`, and `q` (performer username substring or clip UUID) filters plus `limit` / `offset`. Includes recording metadata and report counts. |
| `PATCH` | `/api/admin/clips/:id` | admin | Body `{ action: "hide"\|"restore", note? }`. Hiding sets `deleted_at`, removes pending jobs, marks queued/processing clips `failed` with `hidden by moderator`, and resolves open reports. Restoring clears `deleted_at` and requeues a clip that was interrupted by the hide. |

Hidden clips disappear from the public gallery (the existing public RLS policy
requires `deleted_at IS NULL` and `status='ready'`); owner listing endpoints
continue to exclude soft-deleted rows. The admin SPA adds a **Clips** section
(`/admin/clips`) with report-queue and all-clips tabs, filters, status updates,
and hide/restore controls.

## Phase 6: clip discovery, views, and sharing

Migration `041-clip-views.sql` adds `public.clips.view_count` (non-negative),
a popular-ready index, a public SELECT grant on `view_count`, and the atomic
`increment_clip_view(uuid)` service-role RPC. Only ready, non-deleted clips can
be incremented.

Public clip discovery and view API:

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/clips` | Global ready-clip feed. Query: `kind=auto_highlight\|auto_moment\|user_clip\|showreel`, `sort=new\|popular` (default `new`), optional `performer` key, `limit` 1–48 (default 24), `offset` 0–10000. Returns `{ clips, total, limit, offset }` with recording enrichment. |
| `GET` | `/api/clips/:id` | One ready public clip for direct links; `404` when unavailable. |
| `POST` | `/api/clips/:id/view` | Increment a ready clip's view count via `increment_clip_view`; rate limited to 120/min (burst 20) per client IP. Returns `{ view_count }`; `404` if the clip is unavailable. |

The frontend adds a public `/clips` page (`pages/ClipsPage.tsx`) linked from the
main navigation and footer. It supports Trending/Popular/Newest sorting, kind
filters, optional `?performer=` filtering, pagination ("Load more"), and direct
share links via `/clips?clip=<uuid>`. Opening a clip in either the global feed
or the performer gallery uses the shared `ClipPlayerModal`, which tracks one
view per browser session (`sessionStorage`), shows the live view count, copies
a share link, and exposes the report action. Performer gallery cards now show
view counts as well. Admin clip rows include the view count.

## Phase 7: view integrity and trending clips

Migration `042-clip-views-dedup-trending.sql` (service-role only) adds:

- `public.clip_views` — one row per `(clip_id, viewer_key, viewed_on)` where
  `viewer_key` is a daily SHA-256 fingerprint of IP + user agent + server salt
  (`CLIP_VIEW_SALT`). No raw IP or user agent is stored or exposed.
- `record_clip_view(uuid, text)` — atomically verifies the clip is ready/public,
  inserts the daily view (conflict ignored), increments `clips.view_count` only
  for the first view that day, and returns `(view_count, counted)`.
- `get_trending_clips(p_days, p_limit, p_offset, p_kind, p_performer)` — ready
  clips ranked by unique views in the last 7 days, then total `view_count`,
  then `created_at`, with `recent_views` and pagination `total_count`.

API behavior:

- `POST /api/clips/:id/view` now uses `record_clip_view` and returns
  `{ view_count, counted }`. The client session dedup remains. If migration 042
  is not applied yet, the endpoint falls back to the Phase 6
  `increment_clip_view` counter-only path.
- `GET /api/clips?sort=trending` calls `get_trending_clips`. If the RPC is not
  deployed yet, it degrades to `popular` ordering instead of failing.
- `GET /api/clips` keeps `sort=new` (default), `popular`, and adds `trending`;
  unchanged validation, limit (1–48), and offset (0–10000) clamping.

Frontend `/clips` now defaults to **Trending**, with Popular and Newest tabs
available. Trending results expose `recent_views`, and cards in the feed show a
"This week" unique-view count when present. `PerformerClip` includes optional
`recent_views`; performer gallery queries do not select it.

## Phase 8: authenticated clip likes

Migration `043-clip-likes.sql` adds:

- `public.clips.like_count` (bigint, default `0`, non-negative check), exposed
  to `anon`/`authenticated` through the explicit public column grant, and a
  `(like_count DESC, created_at DESC)` index for the liked feed.
- `public.clip_likes` - one row per `(clip_id, user_id)`, service-role only.
- A trigger on `clip_likes` that keeps `clips.like_count` in sync atomically on
  insert and delete.
- Rebuilt `get_trending_clips(...)` returning `like_count` and using likes as a
  tie-breaker after 7-day unique views.

API surface:

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `GET` | `/api/clips/:id/like` | signed-in user | Current user's like state + live like count for a ready public clip. |
| `POST` | `/api/clips/:id/like` | signed-in user | Idempotently like a ready public clip. Rate limited (60/min, burst 15). Returns `{ liked: true, like_count }`. |
| `DELETE` | `/api/clips/:id/like` | signed-in user | Idempotently remove the user's like. Returns `{ liked: false, like_count }`. |

Public discovery endpoints (`GET /api/clips`, `GET /api/clips/:id`) now include
`like_count` and, when a valid bearer token is supplied, `liked_by_me`.
`GET /api/clips?sort=liked` orders by `like_count DESC, created_at DESC`. Non-ready
or hidden clips return `404` on like routes. If the likes schema is not applied
yet, like routes return `503` and discovery still works without likes.

The frontend `/clips` page adds a **Top liked** tab, displays like counts on
cards, and passes the auth token to discovery queries. `ClipPlayerModal` adds a
toggleable heart/like button (prompting anonymous viewers to sign in), updates
counts in place, and keeps card counts in sync via `onLikeChange`. Performer
gallery cards show like counts and open the same player with the like action.
