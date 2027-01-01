-- 044-moment-ranker-and-feedback.sql
-- Phase 1 + 2 ML moment-selection foundation:
--   1. public.moment_candidates - every scored candidate window (selected or
--      not) with its extracted feature vector and heuristic/model scores.
--   2. public.clip_feedback - watch-time / completion feedback emitted by the
--      clip player. Service-role only; stores no raw user identifiers, only a
--      daily salted viewer key (same scheme as clip_views).
--   3. clips feature/model provenance columns so finished clips can be joined
--      directly to engagement outcomes by the offline ranker trainer.
--   4. get_performer_clip_stats() - aggregate feedback used by the spotlight
--      bandit/rotation policy.
-- Safe to run multiple times (idempotent). Requires 036, 039, 041, 043.

CREATE TABLE IF NOT EXISTS public.moment_candidates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  recording_id uuid REFERENCES public.recordings(id) ON DELETE CASCADE,
  performer_key text NOT NULL,
  performer_username text NOT NULL,
  start_sec numeric(10,2) NOT NULL DEFAULT 0 CHECK (start_sec >= 0),
  duration_sec numeric(10,2) NOT NULL DEFAULT 15 CHECK (duration_sec > 0 AND duration_sec <= 120),
  features jsonb NOT NULL DEFAULT '{}'::jsonb,
  heuristic_score real NOT NULL DEFAULT 0,
  model_score real NOT NULL DEFAULT 0,
  model_version text NOT NULL DEFAULT '',
  selected boolean NOT NULL DEFAULT false,
  reason text NOT NULL DEFAULT 'motion',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_moment_candidates_recording
  ON public.moment_candidates (recording_id, selected DESC, model_score DESC);
CREATE INDEX IF NOT EXISTS idx_moment_candidates_performer_created
  ON public.moment_candidates (performer_key, created_at DESC);

REVOKE ALL ON TABLE public.moment_candidates FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.moment_candidates TO service_role;

ALTER TABLE public.moment_candidates ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "moment_candidates_service_all" ON public.moment_candidates;
CREATE POLICY "moment_candidates_service_all"
  ON public.moment_candidates
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

ALTER TABLE public.clips
  ADD COLUMN IF NOT EXISTS model_version text,
  ADD COLUMN IF NOT EXISTS heuristic_score real,
  ADD COLUMN IF NOT EXISTS feature_json jsonb;

CREATE TABLE IF NOT EXISTS public.clip_feedback (
  id bigserial PRIMARY KEY,
  clip_id uuid NOT NULL REFERENCES public.clips(id) ON DELETE CASCADE,
  viewer_key text NOT NULL DEFAULT '',
  event_type text NOT NULL DEFAULT 'watch'
    CHECK (event_type IN ('watch', 'impression', 'complete', 'share')),
  watched_ms integer NOT NULL DEFAULT 0 CHECK (watched_ms >= 0),
  duration_ms integer NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  completion_pct real NOT NULL DEFAULT 0 CHECK (completion_pct >= 0 AND completion_pct <= 1.001),
  placement text NOT NULL DEFAULT 'unknown',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_clip_feedback_clip_created
  ON public.clip_feedback (clip_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_clip_feedback_created
  ON public.clip_feedback (created_at DESC);

REVOKE ALL ON TABLE public.clip_feedback FROM PUBLIC, anon, authenticated;
REVOKE ALL ON SEQUENCE public.clip_feedback_id_seq FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, DELETE ON TABLE public.clip_feedback TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.clip_feedback_id_seq TO service_role;

ALTER TABLE public.clip_feedback ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "clip_feedback_service_all" ON public.clip_feedback;
CREATE POLICY "clip_feedback_service_all"
  ON public.clip_feedback
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- Aggregate clip outcome stats for one performer. Used by the spotlight
-- bandit to trade off exploitation (known-good incumbent) and exploration
-- (fresh high-scoring clip), without exposing per-viewer feedback.
CREATE OR REPLACE FUNCTION public.get_performer_clip_stats(p_performer_key text)
RETURNS TABLE (
  ready_clips bigint,
  total_views bigint,
  total_likes bigint,
  watch_events bigint,
  avg_completion real
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH keyed AS (
    SELECT c.id, c.view_count, c.like_count
      FROM public.clips c
     WHERE c.performer_key = lower(btrim(coalesce(p_performer_key, '')))
       AND c.status = 'ready'
       AND c.deleted_at IS NULL
  ), fb AS (
    SELECT f.completion_pct
      FROM public.clip_feedback f
      JOIN keyed k ON k.id = f.clip_id
     WHERE f.event_type IN ('watch', 'complete')
  )
  SELECT
    (SELECT COUNT(*)::bigint FROM keyed),
    (SELECT COALESCE(SUM(view_count), 0)::bigint FROM keyed),
    (SELECT COALESCE(SUM(like_count), 0)::bigint FROM keyed),
    (SELECT COUNT(*)::bigint FROM fb),
    (SELECT COALESCE(AVG(completion_pct), 0)::real FROM fb);
$$;

REVOKE ALL ON FUNCTION public.get_performer_clip_stats(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_performer_clip_stats(text) TO service_role;

NOTIFY pgrst, 'reload schema';
