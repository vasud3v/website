-- 043-clip-likes.sql
-- Phase 8: authenticated clip likes.
--   1. public.clip_likes - one row per (clip, user). Service-role only.
--   2. public.clips.like_count - denormalized counter maintained by trigger.
--   3. Rebuild get_trending_clips(...) to include like_count and use likes as
--      a tie-breaker after recent views.
-- Safe to run multiple times (idempotent). Requires 042-clip-views-dedup-trending.sql.
-- Public reads expose only like_count (not who liked); writes are API-only.

ALTER TABLE public.clips
  ADD COLUMN IF NOT EXISTS like_count bigint NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'clips_like_count_nonnegative'
  ) THEN
    ALTER TABLE public.clips
      ADD CONSTRAINT clips_like_count_nonnegative CHECK (like_count >= 0);
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_clips_public_liked
  ON public.clips (like_count DESC, created_at DESC)
  WHERE status = 'ready' AND deleted_at IS NULL;

GRANT SELECT (like_count) ON public.clips TO anon, authenticated;

CREATE TABLE IF NOT EXISTS public.clip_likes (
  clip_id uuid NOT NULL REFERENCES public.clips(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (clip_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_clip_likes_user_created
  ON public.clip_likes (user_id, created_at DESC);

REVOKE ALL ON TABLE public.clip_likes FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, DELETE ON TABLE public.clip_likes TO service_role;

ALTER TABLE public.clip_likes ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "clip_likes_service_all" ON public.clip_likes;
CREATE POLICY "clip_likes_service_all"
  ON public.clip_likes
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- Keep clips.like_count in sync with clip_likes. Runs as definer so the
-- counter update succeeds regardless of the calling role's clips privileges.
CREATE OR REPLACE FUNCTION public.clips_sync_like_count()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    UPDATE public.clips
       SET like_count = like_count + 1
     WHERE id = NEW.clip_id;
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    UPDATE public.clips
       SET like_count = GREATEST(like_count - 1, 0)
     WHERE id = OLD.clip_id;
    RETURN OLD;
  END IF;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.clips_sync_like_count() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS clip_likes_sync_count ON public.clip_likes;
CREATE TRIGGER clip_likes_sync_count
  AFTER INSERT OR DELETE ON public.clip_likes
  FOR EACH ROW
  EXECUTE FUNCTION public.clips_sync_like_count();

-- The return type adds like_count, so the Phase 7 function must be dropped
-- and recreated (CREATE OR REPLACE cannot change a function's result type).
DROP FUNCTION IF EXISTS public.get_trending_clips(integer, integer, integer, text, text);

CREATE FUNCTION public.get_trending_clips(
  p_days integer DEFAULT 7,
  p_limit integer DEFAULT 24,
  p_offset integer DEFAULT 0,
  p_kind text DEFAULT NULL,
  p_performer text DEFAULT NULL
)
RETURNS TABLE (
  id uuid,
  performer_key text,
  performer_username text,
  recording_id uuid,
  kind text,
  source text,
  start_sec numeric,
  duration_sec numeric,
  score real,
  reason text,
  status text,
  clip_url text,
  clip_mirrors jsonb,
  thumb_url text,
  size_bytes bigint,
  view_count bigint,
  like_count bigint,
  created_at timestamptz,
  updated_at timestamptz,
  recent_views bigint,
  total_count bigint
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH bounds AS (
    SELECT GREATEST(1, LEAST(COALESCE(p_days, 7), 30))::integer AS days
  ), recent AS (
    SELECT v.clip_id, COUNT(*)::bigint AS recent_views
      FROM public.clip_views v
      CROSS JOIN bounds b
     WHERE v.viewed_on >= ((now() AT TIME ZONE 'utc')::date - (b.days - 1))
     GROUP BY v.clip_id
  ), filtered AS (
    SELECT
      c.id,
      c.performer_key,
      c.performer_username,
      c.recording_id,
      c.kind,
      c.source,
      c.start_sec,
      c.duration_sec,
      c.score,
      c.reason,
      c.status,
      c.clip_url,
      c.clip_mirrors,
      c.thumb_url,
      c.size_bytes,
      c.view_count,
      c.like_count,
      c.created_at,
      c.updated_at,
      COALESCE(r.recent_views, 0)::bigint AS recent_views
    FROM public.clips c
    LEFT JOIN recent r ON r.clip_id = c.id
   WHERE c.status = 'ready'
     AND c.deleted_at IS NULL
     AND c.clip_url IS NOT NULL
     AND (p_kind IS NULL OR c.kind = p_kind)
     AND (p_performer IS NULL OR c.performer_key = p_performer)
  ), counted AS (
    SELECT f.*, COUNT(*) OVER ()::bigint AS total_count
      FROM filtered f
  )
  SELECT
    id,
    performer_key,
    performer_username,
    recording_id,
    kind,
    source,
    start_sec,
    duration_sec,
    score,
    reason,
    status,
    clip_url,
    clip_mirrors,
    thumb_url,
    size_bytes,
    view_count,
    like_count,
    created_at,
    updated_at,
    recent_views,
    total_count
  FROM counted
  ORDER BY recent_views DESC, like_count DESC, view_count DESC, created_at DESC
  LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 24), 48))
  OFFSET GREATEST(0, LEAST(COALESCE(p_offset, 0), 10000));
$$;

REVOKE ALL ON FUNCTION public.get_trending_clips(integer, integer, integer, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_trending_clips(integer, integer, integer, text, text)
  TO service_role;

NOTIFY pgrst, 'reload schema';
