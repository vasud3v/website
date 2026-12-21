-- ───────────────────────────────────────────────────────────────────────────
-- 029 — Per-video recommendations
--
-- Migration 028 `get_recommended_recordings` is GLOBAL only: it ranks the whole
-- catalogue by age + viewer popularity + intrinsic quality and only drops
-- `p_exclude` ids. VideoDetail's "Recommendations" rail therefore shows the
-- SAME list on every page (only the current id is removed), while the UI claims
-- "Ranked by similarity" / "More like this".
--
-- This replaces `get_recommended_recordings` with a 4-arg version adding
-- `p_id uuid DEFAULT NULL`. When `p_id` is NULL behavior is IDENTICAL to 028
-- (global home rail). When `p_id` is a recording id the ranker:
--   • excludes the current recording itself (and still honours p_exclude), and
--   • ADDS per-video similarity on top of the global score:
--       +2.4 same performer
--       +0.9 × shared normalised-tag count (p.tags_norm ∩ cur.tags_norm)
--       +0.6 same gender
--       +0.8 duration closeness  0.8*(1 - min(|Δdur|/max(dur),1))
-- (mirrors get_related_recordings scoring in migration 028).
--
-- Requires migration 028 applied first (rec_popularity / rec_quality, the
-- recordings.tags_norm column). The Cloudflare worker calls
-- get_recommended_recordings(p_limit, p_exclude, p_mode, p_id); until this is
-- applied `callRankingRpc` returns null and the worker falls back (newest-first,
-- still excluding self + p_exclude), so apply this BEFORE deploying the worker.
-- ───────────────────────────────────────────────────────────────────────────

DROP FUNCTION IF EXISTS public.get_recommended_recordings(integer, text[], text);

CREATE OR REPLACE FUNCTION public.get_recommended_recordings(
  p_limit integer DEFAULT 16,
  p_exclude text[] DEFAULT '{}'::text[],
  p_mode text DEFAULT 'blend',
  p_id uuid DEFAULT NULL
)
RETURNS TABLE (
  id uuid,
  channel_id uuid,
  username character varying,
  filename character varying,
  "timestamp" timestamp with time zone,
  room_title text,
  tags text[],
  viewers integer,
  resolution character varying,
  framerate integer,
  filesize bigint,
  duration double precision,
  gender character varying,
  thumbnail_url text,
  sprite_url text,
  embed_url text,
  preview_url text,
  sprite_vtt_url text,
  instance_id text,
  created_at timestamp with time zone,
  updated_at timestamp with time zone,
  score double precision
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  WITH settings AS (
    SELECT
      greatest(1, least(coalesce(p_limit, 16), 60)) AS limit_n,
      coalesce(nullif(lower(btrim(coalesce(p_mode, 'blend'))), ''), 'blend') AS mode,
      coalesce(p_exclude, '{}'::text[]) AS exclude_ids,
      p_id AS cur_id
  ),
  constants AS (
    SELECT
      CASE s.mode WHEN 'fresh' THEN 4.0 WHEN 'trending' THEN 60.0 ELSE 21.0 END AS half_life_days,
      CASE s.mode WHEN 'trending' THEN 1.15 WHEN 'fresh' THEN 0.35 ELSE 0.90 END AS popularity_weight
    FROM settings AS s
  ),
  -- Current recording (always exactly one row; NULLs when p_id is NULL/unknown).
  cur AS (
    SELECT
      r.username AS cur_username,
      r.gender   AS cur_gender,
      r.duration AS cur_duration,
      coalesce(r.tags_norm, '{}'::text[]) AS cur_ntags
    FROM (SELECT (SELECT cur_id FROM settings) AS id) AS anchor
    LEFT JOIN public.recordings AS r ON r.id = anchor.id
  ),
  pool AS (
    SELECT
      r.*,
      greatest(0.0, extract(epoch FROM (now() - r."timestamp")) / 86400.0) AS age_days
    FROM public.recordings AS r
    CROSS JOIN settings AS s
    WHERE r.thumbnail_url IS NOT NULL
      AND r.id::text <> ALL (s.exclude_ids)
      AND (s.cur_id IS NULL OR r.id <> s.cur_id)
      AND (s.mode <> 'fresh' OR r."timestamp" > now() - interval '21 days')
      -- Playable only, matching public.linked_recordings.
      AND EXISTS (SELECT 1 FROM public.upload_links AS ul WHERE ul.recording_id = r.id)
  ),
  scored AS (
    SELECT
      p.*,
      (
        1.25 * exp(-p.age_days / c.half_life_days)
        + c.popularity_weight * public.rec_popularity(p.viewers)
        + 0.55 * public.rec_quality(p.filesize, p.duration, p.sprite_url)
        -- ── per-video additions (only when p_id IS NOT NULL) ──
        + CASE WHEN s.cur_id IS NOT NULL AND p.username IS NOT DISTINCT FROM cu.cur_username
               THEN 2.4 ELSE 0 END
        + CASE WHEN s.cur_id IS NOT NULL AND cu.cur_gender IS NOT NULL AND p.gender IS NOT DISTINCT FROM cu.cur_gender
               THEN 0.6 ELSE 0 END
        + CASE WHEN s.cur_id IS NOT NULL
               THEN 0.9 * coalesce((
                 SELECT count(*)::double precision
                 FROM unnest(p.tags_norm) AS t(term)
                 WHERE t.term = ANY (cu.cur_ntags)
               ), 0.0)
               ELSE 0 END
        + CASE WHEN s.cur_id IS NOT NULL AND cu.cur_duration > 0 AND p.duration > 0
               THEN 0.8 * (1.0 - least(
                      abs(p.duration - cu.cur_duration) / greatest(cu.cur_duration, p.duration),
                      1.0))
               ELSE 0 END
      ) AS computed_score
    FROM pool AS p
    CROSS JOIN constants AS c
    CROSS JOIN settings AS s
    CROSS JOIN cur AS cu
  )
  SELECT
    s.id, s.channel_id, s.username, s.filename, s."timestamp", s.room_title,
    s.tags, s.viewers, s.resolution, s.framerate, s.filesize, s.duration,
    s.gender, s.thumbnail_url, s.sprite_url, s.embed_url, s.preview_url,
    s.sprite_vtt_url, s.instance_id, s.created_at, s.updated_at,
    s.computed_score AS score
  FROM scored AS s
  ORDER BY s.computed_score DESC, s."timestamp" DESC NULLS LAST, s.id DESC
  LIMIT (SELECT limit_n * 3 FROM settings);
$$;

GRANT EXECUTE ON FUNCTION public.get_recommended_recordings(integer, text[], text, uuid)
  TO anon, authenticated, service_role;
