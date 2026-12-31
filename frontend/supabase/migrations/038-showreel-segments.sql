-- 038-showreel-segments.sql
-- Phase 3: comment-driven composite showreels.
-- A showreel clip stores its source windows as jsonb:
--   [{"start_sec": 123.5, "end_sec": 133.5, "comment_id": 42, "author": "..."}]
-- Single-segment clips leave segments NULL.
-- Safe to run multiple times (idempotent). Requires 036-clips-and-jobs.sql.

ALTER TABLE public.clips
  ADD COLUMN IF NOT EXISTS segments jsonb;

COMMENT ON COLUMN public.clips.segments IS
  'Ordered source windows for composite clips (kind=showreel): [{start_sec,end_sec,comment_id?,author?}]';

-- The showreel for a recording is rebuilt in place when Force is used; keep
-- lookup of an existing showreel per recording fast.
CREATE INDEX IF NOT EXISTS idx_clips_recording_showreel
  ON public.clips (recording_id)
  WHERE kind = 'showreel' AND deleted_at IS NULL;

NOTIFY pgrst, 'reload schema';
