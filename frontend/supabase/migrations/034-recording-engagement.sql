-- 034-recording-engagement.sql
-- Stores compact 10-second engagement buckets per recording (no raw chat text)
-- for lag-aligned highlight moment scoring in the processor nodes.

CREATE TABLE IF NOT EXISTS public.recording_engagement (
  filename text PRIMARY KEY,
  performer_username text NOT NULL,
  buckets jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_recording_engagement_performer
  ON public.recording_engagement (lower(performer_username), updated_at DESC);

GRANT SELECT ON public.recording_engagement TO anon, authenticated;
GRANT ALL ON public.recording_engagement TO service_role;

ALTER TABLE public.recording_engagement ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "recording_engagement_public_read" ON public.recording_engagement;
CREATE POLICY "recording_engagement_public_read"
  ON public.recording_engagement
  FOR SELECT
  USING (true);

DROP POLICY IF EXISTS "recording_engagement_service_write" ON public.recording_engagement;
CREATE POLICY "recording_engagement_service_write"
  ON public.recording_engagement
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);
