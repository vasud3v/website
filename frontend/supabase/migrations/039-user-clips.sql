-- 039-user-clips.sql
-- Phase 4: user clipmaker / My Clips.
--   1. Fast owner listing of active user clips (GET /api/user/clips).
--   2. Keep owner_id and internal error text private from anon/authenticated
--      PostgREST reads while preserving the public ready-clip gallery columns.
-- Writes and owner-scoped reads/deletes go through the authenticated API
-- (service role + explicit owner_id filters); no new write RLS policy is
-- needed. Safe to run multiple times (idempotent). Requires 036-clips-and-jobs.sql.

CREATE INDEX IF NOT EXISTS idx_clips_owner_user_clips
  ON public.clips (owner_id, created_at DESC)
  WHERE owner_id IS NOT NULL
    AND kind = 'user_clip'
    AND deleted_at IS NULL;

-- Replace the table-wide SELECT grant from 036 with an explicit public column
-- list. Public gallery queries only need these columns; owner_id would link
-- clips to auth users and error is internal worker state.
REVOKE SELECT ON public.clips FROM anon, authenticated;
GRANT SELECT (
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
  created_at,
  updated_at,
  deleted_at
) ON public.clips TO anon, authenticated;

NOTIFY pgrst, 'reload schema';
