-- 033-performer-highlights.sql
-- Stores ONE best 15-second highlight clip per performer ("recu.me" style).
-- Safe to run multiple times (idempotent).

CREATE TABLE IF NOT EXISTS public.performer_highlights (
  performer_key text PRIMARY KEY,
  performer_username text NOT NULL,
  recording_id uuid REFERENCES public.recordings(id) ON DELETE SET NULL,
  start_sec integer NOT NULL DEFAULT 0 CHECK (start_sec >= 0),
  duration_sec integer NOT NULL DEFAULT 15 CHECK (duration_sec > 0 AND duration_sec <= 60),
  score real NOT NULL DEFAULT 0,
  reason text NOT NULL DEFAULT 'motion',
  clip_url text NOT NULL,
  clip_mirrors jsonb NOT NULL DEFAULT '{}'::jsonb,
  thumb_url text,
  size_bytes bigint NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_performer_highlights_updated_at
  ON public.performer_highlights (updated_at DESC);

GRANT SELECT ON public.performer_highlights TO anon, authenticated;
GRANT ALL ON public.performer_highlights TO service_role;

ALTER TABLE public.performer_highlights ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "performer_highlights_public_read" ON public.performer_highlights;
CREATE POLICY "performer_highlights_public_read"
  ON public.performer_highlights
  FOR SELECT
  USING (true);

DROP POLICY IF EXISTS "performer_highlights_service_write" ON public.performer_highlights;
CREATE POLICY "performer_highlights_service_write"
  ON public.performer_highlights
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);
