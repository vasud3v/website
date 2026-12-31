-- 040-clip-reports.sql
-- Phase 5: clip reporting and moderation queue.
--   * Signed-in viewers can report a public ready clip once.
--   * Admins review reports and can hide/restore any clip.
-- Reports and moderation writes are service-role API only; anon/authenticated
-- clients have no direct table access.
-- Safe to run multiple times (idempotent). Requires 036-clips-and-jobs.sql.

CREATE TABLE IF NOT EXISTS public.clip_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clip_id uuid NOT NULL REFERENCES public.clips(id) ON DELETE CASCADE,
  reporter_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  reason text NOT NULL CHECK (reason IN (
    'privacy',
    'consent',
    'minors',
    'copyright',
    'impersonation',
    'harassment',
    'spam',
    'other'
  )),
  details text CHECK (details IS NULL OR char_length(details) <= 2000),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'reviewing', 'resolved', 'dismissed')),
  admin_notes text CHECK (admin_notes IS NULL OR char_length(admin_notes) <= 3000),
  reviewed_at timestamptz,
  reviewed_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_clip_reports_status_created
  ON public.clip_reports (status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_clip_reports_clip_created
  ON public.clip_reports (clip_id, created_at DESC);

-- One report per signed-in reporter per clip; a second POST returns 409.
CREATE UNIQUE INDEX IF NOT EXISTS idx_clip_reports_clip_reporter
  ON public.clip_reports (clip_id, reporter_id)
  WHERE reporter_id IS NOT NULL;

REVOKE ALL ON public.clip_reports FROM anon, authenticated;
GRANT ALL ON public.clip_reports TO service_role;

ALTER TABLE public.clip_reports ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "clip_reports_service_write" ON public.clip_reports;
CREATE POLICY "clip_reports_service_write"
  ON public.clip_reports
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

NOTIFY pgrst, 'reload schema';
