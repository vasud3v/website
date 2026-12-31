# Implementation Plan: One Best 15s Highlight Clip Per Performer ("Recu.me Style")

Verified against the live codebase (`recordings.id` = `uuid`, `mewpocket.go` album routing & `Timeout: 0`, `fileditch.go` `120m` timeout & 45-day reclaim, `anondrop_resolve.go`, and `worker.go` remux/cleanup lifecycle).

## Goal

Maintain **one crisp, smooth, 15-second HD highlight clip per performer** (under 20 MB, typically **4–8 MB** at `1280×720` H.264 CRF 25 `faststart`), hosted **free with no card** on **Catbox → MewPocket (`clips` album) → FileDitch → AnonDrop**, stored in Supabase **`performer_highlights`**, and played smoothly in [PerformerSpotlight.tsx](file:///c:/Users/basud/OneDrive/Desktop/chuglii/frontend/artifacts/video-archive/src/components/PerformerSpotlight.tsx).

## Critical Guards Verified in Code

1. **`public.recordings.id` is `uuid`** (confirmed in `001_aggregate_rpcs.sql:45` and `006-security-day.sql:113`) — use `recording_id uuid references public.recordings(id) on delete set null` (NOT `text`).
2. **MewPocket album isolation (`mewpocket.go:730–755`):**
   - Currently routes every `.mp4` into `MEWPOCKET_ALBUM_VIDEO`, which `MEWPOCKET_DELETE_AFTER_FANOUT=1` cleans up.
   - Add a dedicated `clips` album kind (`MEWPOCKET_ALBUM_CLIPS`, triggered by `.highlight.mp4` filename suffix) so master cleanup **never** deletes highlight clips.
3. **Tight per-host upload timeouts:**
   - `MewPocketUploader.client` has `Timeout: 0` (`mewpocket.go:80`) and `FileDitchUploader.client` has `120m` (`fileditch.go:40`).
   - Wrap **every** highlight upload in `context.WithTimeout(ctx, 45*time.Second)`.
4. **Host priority & expiry:**
   - **#1 Catbox.moe:** direct `files.catbox.moe/*.mp4`, permanent, Range-capable.
   - **#2 MewPocket (`clips` album):** direct CDN link, Range-capable, self-hosted.
   - **#3 FileDitch:** direct fallback (45-day untouched reclaim — never sole copy).
   - **#4 AnonDrop:** unlimited mirror; resolve `?download=true` at upload time via `ResolveAnonDropDirectURL` (keep last because it may need `Referer` / return `attachment`).
5. **Hard 20 MB cap & disk hygiene:**
   - Encode 15s at `min(1280,iw):-2`, `libx264 -preset veryfast -crf 25 -pix_fmt yuv420p`, `aac 96k`, `-movflags +faststart`.
   - Verify `50 KB < size < 20 MB`. If `> 20 MB`, re-encode once at `min(854,iw):-2`, CRF 28.
   - Always `defer os.Remove(...)` temp `.highlight.mp4` and `.highlight.jpg` immediately after upload (prevents `node-6b` low-disk stalls).
6. **Non-fatal & time-boxed:**
   - Run under a hard `90 * time.Second` context deadline after remux in `worker.go:792` (before `cleanupMewPocketMaster` at `worker.go:867`).
   - Kill switch env var: `PROCESSOR_HIGHLIGHTS_ENABLED` (default `true`).
   - Failure logs a warning and NEVER fails the recording's main upload/fan-out.

## Replacement Rule (1 Row Per Performer)

When a recording finishes remuxing, score its **#1 best 15-second peak**. Replace the performer's existing row in `performer_highlights` **only if**:
- The performer has **no highlight yet**, OR
- **`new_score > existing.score`** (strictly better moment), OR
- Existing highlight is **older than 14 days** (keeps the spotlight fresh).

Otherwise **skip cutting & uploading completely** (saves CPU, disk, and upload quota).

---

## Phased Tasks

### Phase 1: Database Migration
- **File:** `frontend/supabase/migrations/033-performer-highlights.sql`
- Table `public.performer_highlights`:
  - `performer_key text primary key` (`lower(performer_username)`)
  - `performer_username text not null`
  - `recording_id uuid references public.recordings(id) on delete set null`
  - `start_sec integer not null default 0`
  - `duration_sec integer not null default 15`
  - `score real not null default 0`
  - `reason text not null default 'motion'` (`tip_spike` | `chat_burst` | `motion` | `audio`)
  - `clip_url text not null`
  - `clip_mirrors jsonb not null default '{}'::jsonb`
  - `thumb_url text`
  - `size_bytes bigint not null default 0`
  - `updated_at timestamptz not null default now()`
- RLS: public `SELECT`; `service_role` full access.

### Phase 2: MewPocket `clips` Album Support
- **File:** `backend/uploader/mewpocket.go`
- Add `clips` kind for `.highlight.mp4` files (reads `MEWPOCKET_ALBUM_CLIPS`, auto-creates if missing, never touched by master cleanup).

### Phase 3: Highlight Scorer, Cutter & Unit Tests
- **Files:** `backend/processnode/highlights.go`, `backend/processnode/highlights_test.go`
- Pure FFmpeg timeline analysis (hard 90s cap):
  - **Motion:** `scale=160:90,fps=1,select='gte(scene,0)',metadata=print`
  - **Audio RMS:** `asetnsamples=48000,astats=metadata=1:reset=1,ametadata=print` (muted/missing audio degrades cleanly to 100% motion)
- **Peak picker:**
  - Skip recordings `< 120s` (return cleanly, no error)
  - Skip first/last `60s`
  - 7s rolling average smoothing
  - Per-signal z-score normalization
  - Single #1 peak with `6s` pre-roll (`duration = 15s`, clamped to real decoded duration)
- **Cutter:** `1280×720` max, CRF 25 `faststart`, with automatic `854×480` CRF 28 retry if `> 20 MB`, plus poster frame JPG at `start_sec + 5`.
- **Unit tests:** short video skip, muted fallback, smoothing/peak selection, 20 MB size gate, replacement rule (`no existing`, `higher score`, `older than 14 days`, `skip worse/fresh`).

### Phase 4: Multi-Host Uploader + `worker.go` Hook
- **Files:** `backend/processnode/highlights_upload.go`, `backend/processnode/worker.go`, `backend/database/` helper
- Parallel upload to **Catbox, MewPocket (`clips` album), FileDitch, AnonDrop** (`45s` timeout each).
- Succeed if `>= 1` host returns a valid URL; pick primary in priority order `Catbox > MewPocket > FileDitch > AnonDrop`.
- Hook cleanly into `worker.go` after remux (before `cleanupMewPocketMaster`), gated by `PROCESSOR_HIGHLIGHTS_ENABLED`.
- Always delete temp files via `defer os.Remove(...)`.

### Phase 5: Frontend Playback in `PerformerSpotlight.tsx`
- **Files:** `frontend/artifacts/video-archive/src/pages/PerformerProfile.tsx`, `frontend/artifacts/video-archive/src/components/PerformerSpotlight.tsx`
- Fetch the performer's single `performer_highlights` row alongside profile data.
- If present (and not `navigator.connection?.saveData`): play `<video src={clip_url} poster={thumb_url} autoPlay muted loop playsInline />` with **automatic failover through `clip_mirrors` (`Catbox → MewPocket → FileDitch → AnonDrop`)** and a subtle mute/unmute toggle.
- Render **`Highlights`** + date + reason pill + **`Watch highlighted moment (MM:SS)`** linking to `/video/{recording_id}?t={start_sec}`.
- Fall back seamlessly to the existing sprite/WebP/thumbnail spotlight if the performer has no clip yet or all mirrors fail.

### Phase 6 (Follow-Up): Live Chat & Tip Engagement Sidecar
- Non-blocking recorder goroutine (`backend/channel/engagement.go`) emitting 10s buckets (`tip_tokens`, `unique_tippers`, `unique_chatters`, `goal_hit`, `viewer_delta`).
- Shift engagement spikes **10s backwards** (`arXiv:2407.12002` modality lag) before fusing:
  `0.45 * tip_spike(t+10) + 0.25 * chat_zscore(t+10) + 0.15 * audio(t) + 0.15 * motion(t)`.

## Verification Plan
- `go build ./...` and `go test ./processnode/ ./uploader/ -count=1` in `backend/`
- `pnpm --filter @workspace/video-archive run typecheck` in `frontend/`
- Apply `033-performer-highlights.sql` to Supabase and confirm row read/upsert
- Confirm live clip `< 20 MB`, plays smoothly with HTTP `206` Range support, and falls back cleanly on mirror failure.
