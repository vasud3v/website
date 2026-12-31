-- 042-clip-views-dedup-trending.sql
-- Phase 7: clip view integrity + recent-views trending ranking.
--   1. public.clip_views - one row per (clip, viewer/day). Service-role only.
--   2. record_clip_view(clip, viewer) - atomically dedupes a daily view and
--      increments clips.view_count only for the first view that day.
--   3. get_trending_clips(...) - ready clips ranked by views in the last N
--      days (default 7), with total view count and created_at tie-breakers.
-- Safe to run multiple times (idempotent). Requires 041-clip-views.sql.
-- NOTE: service_role writes are API-only; anon/authenticated cannot read
-- clip_views (no grants, RLS enabled with no public policies).

CREATE TABLE IF NOT EXISTS public.clip_views (
  clip_id uuid NOT NULL REFERENCES public.clips(id) ON DELETE CASCADE,
  viewer_key text NOT NULL CHECK (char_length(viewer_key) > 0),
  viewed_on date NOT NULL DEFAULT ((now() AT TIME ZONE 'utc')::date),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (clip_id, viewer_key, viewed_on)
);

CREATE INDEX IF NOT EXISTS idx_clip_views_recent
  ON public.clip_views (viewed_on DESC, clip_id);

REVOKE ALL ON TABLE public.clip_views FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, DELETE ON TABLE public.clip_views TO service_role;

ALTER TABLE public.clip_views ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "clip_views_service_all" ON public.clip_views;
CREATE POLICY "clip_views_service_all"
  ON public.clip_views
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- Record a clip view for one viewer/day. Returns one row:
--   view_count - current total after this call
--   counted    - true when this call performed the increment
-- Returns zero rows when the clip is not public/ready (API maps to 404).
CREATE OR REPLACE FUNCTION public.record_clip_view(
  p_clip_id uuid,
  p_viewer_key text
)
RETURNS TABLE(view_count bigint, counted boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_key text := left(btrim(coalesce(p_viewer_key, '')), 128);
  v_count bigint;
  v_inserted boolean := false;
BEGIN
  IF v_key IS NULL OR v_key = '' THEN
    RAISE EXCEPTION 'viewer key is required' USING ERRCODE = '22023';
  END IF;

  -- Serialize per clip and verify it is still publicly visible.
  PERFORM 1
    FROM public.clips c
   WHERE c.id = p_clip_id
     AND c.status = 'ready'
     AND c.deleted_at IS NULL
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  INSERT INTO public.clip_views (clip_id, viewer_key, viewed_on)
  VALUES (p_clip_id, v_key, (now() AT TIME ZONE 'utc')::date)
  ON CONFLICT (clip_id, viewer_key, viewed_on) DO NOTHING;
  v_inserted := FOUND;

  IF v_inserted THEN
    UPDATE public.clips c
       SET view_count = c.view_count + 1
     WHERE c.id = p_clip_id
     RETURNING c.view_count INTO v_count;
  ELSE
    SELECT c.view_count
      INTO v_count
      FROM public.clips c
     WHERE c.id = p_clip_id;
  END IF;

  IF v_count IS NULL THEN
    RETURN;
  END IF;

  RETURN QUERY SELECT v_count, v_inserted;
END;
$$;

REVOKE ALL ON FUNCTION public.record_clip_view(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_clip_view(uuid, text) TO service_role;

-- Ready clips ranked by unique views in the recent window. total_count is the
-- number of matching clips before LIMIT/OFFSET so the API can paginate.
CREATE OR REPLACE FUNCTION public.get_trending_clips(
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
    created_at,
    updated_at,
    recent_views,
    total_count
  FROM counted
  ORDER BY recent_views DESC, view_count DESC, created_at DESC
  LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 24), 48))
  OFFSET GREATEST(0, LEAST(COALESCE(p_offset, 0), 10000));
$$;

REVOKE ALL ON FUNCTION public.get_trending_clips(integer, integer, integer, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_trending_clips(integer, integer, integer, text, text)
  TO service_role;

NOTIFY pgrst, 'reload schema';
