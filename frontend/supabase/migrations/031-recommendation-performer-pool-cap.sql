-- ───────────────────────────────────────────────────────────────────────────
-- 031 — Recommendation per-performer pool cap
--
-- BUG (measured in production): a video from a prolific performer (e.g. one
-- with 136 videos) got 12/12 same-performer rows on the VideoDetail
-- "Recommendations" rail. Root cause: both ranking functions truncate the
-- scored pool with `LIMIT limit_n * 3` BEFORE the worker's
-- `maxPerPerformer: 2` diversity cap ever sees the rows, and same-performer
-- similarity (+2.4) plus shared-tag/duration bonuses rank that performer's
-- whole catalogue above everyone else. When the truncated pool is a single
-- performer, the worker's diversity cap backfills from that same overflow
-- and the rail stays single-performer.
--
-- FIX: cap the returned pool at 6 rows per username (row_number partition).
-- Same-performer similarity is preserved (their top rows still rank first);
-- the worker's display cap of 2 continues to apply on top. Applies to both
-- get_recommended_recordings (029) and get_related_recordings (028).
-- No signature changes; purely a window function + WHERE inside each body.
--
-- Tuning (same day, applied over the first version of this migration):
--   pool cap 6 -> 4 and same-performer weight 2.4 -> 1.8 after live
--   measurement: the rail already read well at cap 6, but a lower cap and
--   weight give non-same-performer candidates more headroom while the
--   performer's own two best matches still lead the rail (display cap 2).
-- ───────────────────────────────────────────────────────────────────────────

DROP FUNCTION IF EXISTS public.get_recommended_recordings(integer, text[], text);
DROP FUNCTION IF EXISTS public.get_recommended_recordings(integer, text[], text, uuid);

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
               THEN 1.8 ELSE 0 END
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
  ),
  ranked AS (
    SELECT
      s.*,
      -- Per-performer pool cap (migration 031): a prolific performer (or one
      -- whose videos all share the current video's tags) otherwise fills the
      -- entire truncated pool — LIMIT runs BEFORE the worker's
      -- maxPerPerformer diversity cap — so the per-video rail collapsed to a
      -- single username (measured: 12/12 recommendations from one performer).
      -- Keep at most PERFORMER_POOL_CAP rows per performer in the returned
      -- pool; the worker still applies its display-level cap of 2.
      row_number() OVER (
        PARTITION BY lower(s.username)
        ORDER BY s.computed_score DESC, s."timestamp" DESC NULLS LAST, s.id DESC
      ) AS performer_rank
    FROM scored AS s
  )
  SELECT
    s.id, s.channel_id, s.username, s.filename, s."timestamp", s.room_title,
    s.tags, s.viewers, s.resolution, s.framerate, s.filesize, s.duration,
    s.gender, s.thumbnail_url, s.sprite_url, s.embed_url, s.preview_url,
    s.sprite_vtt_url, s.instance_id, s.created_at, s.updated_at,
    s.computed_score AS score
  FROM ranked AS s
  WHERE s.performer_rank <= 4
  ORDER BY s.computed_score DESC, s."timestamp" DESC NULLS LAST, s.id DESC
  LIMIT (SELECT limit_n * 3 FROM settings);
$$;

GRANT EXECUTE ON FUNCTION public.get_recommended_recordings(integer, text[], text, uuid)
  TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.get_related_recordings(
  p_id uuid,
  p_limit integer DEFAULT 12,
  p_exclude text[] DEFAULT '{}'::text[]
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
      greatest(1, least(coalesce(p_limit, 12), 48)) AS limit_n,
      coalesce(p_exclude, '{}'::text[]) AS exclude_ids
  ),
  cur AS (
    SELECT
      r.id,
      r.username,
      r.gender,
      r.duration,
      coalesce(r.tags_norm, '{}'::text[]) AS ntags
    FROM public.recordings AS r
    WHERE r.id = p_id
  ),
  primary_pool AS (
    SELECT r.*
    FROM public.recordings AS r
    CROSS JOIN cur
    CROSS JOIN settings AS s
    WHERE r.id <> cur.id
      AND r.thumbnail_url IS NOT NULL
      AND r.id::text <> ALL (s.exclude_ids)
      AND EXISTS (SELECT 1 FROM public.upload_links AS ul WHERE ul.recording_id = r.id)
      AND (
        (cur.username IS NOT NULL AND r.username = cur.username)
        OR (cardinality(cur.ntags) > 0 AND r.tags_norm && cur.ntags)
      )
    ORDER BY r."timestamp" DESC NULLS LAST
    LIMIT 400
  ),
  fallback_pool AS (
    SELECT r.*
    FROM public.recordings AS r
    CROSS JOIN cur
    CROSS JOIN settings AS s
    WHERE r.id <> cur.id
      AND r.thumbnail_url IS NOT NULL
      AND r.id::text <> ALL (s.exclude_ids)
      AND EXISTS (SELECT 1 FROM public.upload_links AS ul WHERE ul.recording_id = r.id)
      AND NOT EXISTS (SELECT 1 FROM primary_pool AS pp WHERE pp.id = r.id)
    ORDER BY
      (cur.gender IS NOT NULL AND r.gender = cur.gender) DESC,
      r."timestamp" DESC NULLS LAST
    LIMIT 120
  ),
  pool AS (
    SELECT * FROM primary_pool
    UNION ALL
    SELECT * FROM fallback_pool
  ),
  -- IDF is computed once per distinct tag on the current recording instead of
  -- once per (candidate × tag): the earlier shape ran thousands of GIN counts
  -- and dominated the request time.
  catalogue AS (
    SELECT count(*)::double precision AS n FROM public.recordings
  ),
  tag_idf AS MATERIALIZED (
    SELECT
      tg.term AS tag,
      ln(1.0 + c.n / (1.0 + (
        SELECT count(*) FROM public.recordings AS r2
        WHERE r2.tags_norm @> ARRAY[tg.term]
      ))) AS idf
    FROM cur
    CROSS JOIN catalogue AS c
    CROSS JOIN LATERAL unnest(cur.ntags) AS tg(term)
  ),
  scored AS (
    SELECT
      p.*,
      (
        coalesce((
          SELECT sum(ti.idf)
          FROM unnest(p.tags_norm) AS shared(tag)
          JOIN tag_idf AS ti ON ti.tag = shared.tag
        ), 0.0) * 0.9
        + CASE WHEN cur.username IS NOT NULL AND p.username = cur.username THEN 1.8 ELSE 0 END
        + CASE WHEN cur.gender IS NOT NULL AND p.gender = cur.gender THEN 0.6 ELSE 0 END
        + CASE WHEN cur.duration > 0 AND p.duration > 0
               THEN 0.8 * (1.0 - least(
                      abs(p.duration - cur.duration) / greatest(cur.duration, p.duration),
                      1.0))
               ELSE 0 END
        + 0.45 * exp(-greatest(0.0, extract(epoch FROM (now() - p."timestamp")) / 86400.0) / 120.0)
        + 0.30 * public.rec_popularity(p.viewers)
        + 0.25 * public.rec_quality(p.filesize, p.duration, p.sprite_url)
      ) AS computed_score
    FROM pool AS p
    CROSS JOIN cur
  ),
  ranked AS (
    SELECT
      s.*,
      -- Per-performer pool cap (migration 031): a prolific performer (or one
      -- whose videos all share the current video's tags) otherwise fills the
      -- entire truncated pool — LIMIT runs BEFORE the worker's
      -- maxPerPerformer diversity cap — so the per-video rail collapsed to a
      -- single username (measured: 12/12 recommendations from one performer).
      -- Keep at most PERFORMER_POOL_CAP rows per performer in the returned
      -- pool; the worker still applies its display-level cap of 2.
      row_number() OVER (
        PARTITION BY lower(s.username)
        ORDER BY s.computed_score DESC, s."timestamp" DESC NULLS LAST, s.id DESC
      ) AS performer_rank
    FROM scored AS s
  )
  SELECT
    s.id, s.channel_id, s.username, s.filename, s."timestamp", s.room_title,
    s.tags, s.viewers, s.resolution, s.framerate, s.filesize, s.duration,
    s.gender, s.thumbnail_url, s.sprite_url, s.embed_url, s.preview_url,
    s.sprite_vtt_url, s.instance_id, s.created_at, s.updated_at,
    s.computed_score AS score
  FROM ranked AS s
  WHERE s.performer_rank <= 4
  ORDER BY s.computed_score DESC, s."timestamp" DESC NULLS LAST, s.id DESC
  LIMIT (SELECT limit_n * 3 FROM settings);
$$;

GRANT EXECUTE ON FUNCTION public.get_related_recordings(uuid, integer, text[])
  TO anon, authenticated, service_role;
