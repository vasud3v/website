-- 035-performer-highlights-lock.sql
-- Adds optional admin lock flag so manually pinned performer highlights
-- are never overwritten automatically by newer processor runs.
-- Safe to run multiple times (idempotent).

ALTER TABLE public.performer_highlights
  ADD COLUMN IF NOT EXISTS locked boolean NOT NULL DEFAULT false;

NOTIFY pgrst, 'reload schema';
