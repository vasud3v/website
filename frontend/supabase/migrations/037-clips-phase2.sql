-- 037-clips-phase2.sql
-- Phase 2 hardening for multi-clip support:
--   1. Prevent duplicate automatic clips for the same recording moment.
--   2. Index the ready-clip gallery query used by performer profile clips.
-- Safe to run multiple times (idempotent). Requires 036-clips-and-jobs.sql.

CREATE UNIQUE INDEX IF NOT EXISTS idx_clips_auto_dedupe
  ON public.clips (recording_id, kind, start_sec)
  WHERE recording_id IS NOT NULL
    AND kind IN ('auto_highlight', 'auto_moment')
    AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_clips_performer_ready_created
  ON public.clips (performer_key, created_at DESC)
  WHERE status = 'ready' AND deleted_at IS NULL;

NOTIFY pgrst, 'reload schema';
