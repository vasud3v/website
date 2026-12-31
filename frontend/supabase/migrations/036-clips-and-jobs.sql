-- 036-clips-and-jobs.sql
-- Phase 1 clip foundation:
--   1. public.clips — one row per generated highlight/moment/user clip, so a
--      performer can have many clips while performer_highlights remains the
--      featured spotlight pointer.
--   2. public.clip_jobs — one recoverable retryable job per clip.
--   3. claim_clip_job(worker) — atomic queue claim used by cmd/clipworker.
-- Safe to run multiple times (idempotent).

CREATE TABLE IF NOT EXISTS public.clips (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  performer_key text NOT NULL,
  performer_username text NOT NULL,
  recording_id uuid REFERENCES public.recordings(id) ON DELETE SET NULL,
  owner_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  kind text NOT NULL DEFAULT 'auto_highlight'
    CHECK (kind IN ('auto_highlight', 'auto_moment', 'user_clip', 'showreel')),
  source text NOT NULL DEFAULT 'motion',
  start_sec numeric(10,2) NOT NULL DEFAULT 0 CHECK (start_sec >= 0),
  duration_sec numeric(10,2) NOT NULL DEFAULT 15
    CHECK (duration_sec > 0 AND duration_sec <= 120),
  score real NOT NULL DEFAULT 0,
  reason text NOT NULL DEFAULT 'motion',
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'processing', 'ready', 'failed')),
  clip_url text,
  clip_mirrors jsonb NOT NULL DEFAULT '{}'::jsonb,
  thumb_url text,
  size_bytes bigint NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);

CREATE INDEX IF NOT EXISTS idx_clips_performer_ready
  ON public.clips (performer_key, created_at DESC)
  WHERE status = 'ready' AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_clips_recording
  ON public.clips (recording_id)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_clips_status
  ON public.clips (status, updated_at DESC);

CREATE TABLE IF NOT EXISTS public.clip_jobs (
  clip_id uuid PRIMARY KEY REFERENCES public.clips(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'processing', 'done', 'failed')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts integer NOT NULL DEFAULT 3 CHECK (max_attempts > 0),
  available_at timestamptz NOT NULL DEFAULT now(),
  locked_at timestamptz,
  locked_by text,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_clip_jobs_claim
  ON public.clip_jobs (status, available_at, created_at)
  WHERE status IN ('queued', 'processing');

GRANT SELECT ON public.clips TO anon, authenticated;
GRANT ALL ON public.clips TO service_role;

ALTER TABLE public.clips ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "clips_public_ready_read" ON public.clips;
CREATE POLICY "clips_public_ready_read"
  ON public.clips
  FOR SELECT
  USING (status = 'ready' AND deleted_at IS NULL);

DROP POLICY IF EXISTS "clips_service_write" ON public.clips;
CREATE POLICY "clips_service_write"
  ON public.clips
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

REVOKE ALL ON public.clip_jobs FROM anon, authenticated;
GRANT ALL ON public.clip_jobs TO service_role;

ALTER TABLE public.clip_jobs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "clip_jobs_service_write" ON public.clip_jobs;
CREATE POLICY "clip_jobs_service_write"
  ON public.clip_jobs
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- Atomic claim: requeue stale claims, then lock the oldest due queued job.
CREATE OR REPLACE FUNCTION public.claim_clip_job(p_worker text)
RETURNS SETOF public.clip_jobs
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now timestamptz := now();
  v_stale_cutoff timestamptz := now() - interval '15 minutes';
  v_job public.clip_jobs;
BEGIN
  -- Claims whose worker died are requeued while attempts remain.
  UPDATE public.clip_jobs
     SET status = 'queued',
         locked_at = NULL,
         locked_by = NULL,
         available_at = v_now,
         updated_at = v_now
   WHERE status = 'processing'
     AND locked_at < v_stale_cutoff
     AND attempts < max_attempts;

  -- Exhausted stale claims become failed.
  UPDATE public.clip_jobs
     SET status = 'failed',
         locked_at = NULL,
         locked_by = NULL,
         error = COALESCE(NULLIF(error, ''), 'worker claim expired'),
         updated_at = v_now
   WHERE status = 'processing'
     AND locked_at < v_stale_cutoff
     AND attempts >= max_attempts;

  SELECT *
    INTO v_job
    FROM public.clip_jobs
   WHERE status = 'queued'
     AND available_at <= v_now
     AND attempts < max_attempts
   ORDER BY created_at ASC
   LIMIT 1
   FOR UPDATE SKIP LOCKED;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  UPDATE public.clip_jobs
     SET status = 'processing',
         attempts = attempts + 1,
         locked_at = v_now,
         locked_by = p_worker,
         updated_at = v_now
   WHERE clip_id = v_job.clip_id
   RETURNING * INTO v_job;

  RETURN NEXT v_job;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_clip_job(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.claim_clip_job(text) TO service_role;

NOTIFY pgrst, 'reload schema';
