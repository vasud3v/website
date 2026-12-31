-- 041-clip-views.sql
-- Phase 6: public clip view counts, popular ordering, and shareable clip links.
--   * Adds clips.view_count and a popular-ready index.
--   * Adds atomic increment_clip_view(uuid) for the API service role.
--   * Grants public SELECT only on view_count (existing public columns remain
--     from 039-user-clips.sql).
-- Safe to run multiple times (idempotent). Requires 036-clips-and-jobs.sql
-- and 039-user-clips.sql.

ALTER TABLE public.clips
  ADD COLUMN IF NOT EXISTS view_count bigint NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'clips_view_count_nonnegative'
  ) THEN
    ALTER TABLE public.clips
      ADD CONSTRAINT clips_view_count_nonnegative CHECK (view_count >= 0);
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_clips_public_popular
  ON public.clips (view_count DESC, created_at DESC)
  WHERE status = 'ready' AND deleted_at IS NULL;

GRANT SELECT (view_count) ON public.clips TO anon, authenticated;

CREATE OR REPLACE FUNCTION public.increment_clip_view(p_clip_id uuid)
RETURNS bigint
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  UPDATE public.clips
     SET view_count = view_count + 1
   WHERE id = p_clip_id
     AND status = 'ready'
     AND deleted_at IS NULL
  RETURNING view_count;
$$;

REVOKE ALL ON FUNCTION public.increment_clip_view(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_clip_view(uuid) TO service_role;

NOTIFY pgrst, 'reload schema';
