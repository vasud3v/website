-- 028-recording-recommendations.sql
--
-- Global (non-personalised) ranking for the CAM RECORDING catalogue only.
--
-- Scope guardrails:
--   * Reads public.recordings / its aggregates. Nothing here touches the
--     scraped_videos / leak / viral-MMS tables or their RPCs.
--   * No writes, no user profiling: every score is derived from content
--     metadata (tags, performer, duration, size, age, viewers) plus optional
--     site-wide engagement counts that start at zero and only ever grow.
--   * Additive: one generated column + indexes + new functions. Existing
--     endpoints keep working if these functions are never called.
--
-- Why the generated column: 44% of recordings have tags, but the raw arrays are
-- noisy (`doggy style` vs `doggy-style`, composites like `a#b#c`, zero-width
-- chars, numeric junk). Normalising once at write time lets us index the
-- canonical form, which makes tag similarity cheap and stable.
--
-- Rollout order: apply this migration BEFORE deploying the worker routes that
-- call the new functions. The worker falls back to its previous behaviour when
-- an RPC is missing.

-- ───────────────────────────────────────────────────────────────────────────
-- 1. Tag normalisation
-- ───────────────────────────────────────────────────────────────────────────

-- lower → split composite `#` / `,` tags → strip separators + zero-width
-- characters → collapse whitespace. Drops empty, 1-char, purely numeric and
-- "none" placeholders. IMMUTABLE so it can back a generated column.
CREATE OR REPLACE FUNCTION public.rec_norm_tags(p_tags text[])
RETURNS text[]
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
  SELECT coalesce(array_agg(DISTINCT candidate ORDER BY candidate), '{}'::text[])
  FROM (
    SELECT btrim(
             regexp_replace(
               translate(
                 lower(replace(replace(part, '_', ' '), '-', ' ')),
                 U&'\200B\200C\200D\200E\200F\FEFF',
                 ''
               ),
               '\s+', ' ', 'g'
             )
           ) AS candidate
    FROM unnest(coalesce(p_tags, '{}'::text[])) AS raw
    CROSS JOIN LATERAL unnest(string_to_array(replace(coalesce(raw, ''), ',', '#'), '#')) AS part
  ) AS candidates
  WHERE candidate IS NOT NULL
    AND length(candidate) BETWEEN 2 AND 48
    AND candidate !~ '^[0-9]+$'
    AND candidate <> 'none';
$$;

REVOKE ALL ON FUNCTION public.rec_norm_tags(text[]) FROM PUBLIC;

-- One-time table rewrite (13.7k rows). New rows are computed automatically.
ALTER TABLE public.recordings
  ADD COLUMN IF NOT EXISTS tags_norm text[]
  GENERATED ALWAYS AS (public.rec_norm_tags(tags)) STORED;

CREATE INDEX IF NOT EXISTS recordings_tags_norm_gin_idx
  ON public.recordings USING gin (tags_norm);

-- Age + popularity already have supporting indexes; this one keeps the
-- "thumbnail-only catalogue" scan cheap for the recommendation query.
CREATE INDEX IF NOT EXISTS recordings_landscape_hot_idx
  ON public.recordings ("timestamp" DESC NULLS LAST, id DESC)
  WHERE thumbnail_url IS NOT NULL;

-- ───────────────────────────────────────────────────────────────────────────
-- 2. Shared scoring helpers
-- ───────────────────────────────────────────────────────────────────────────

-- Inverse document frequency of one normalised tag over the catalogue.
-- Rare tags carry more signal than `blowjob` (2.5k recordings).
CREATE OR REPLACE FUNCTION public.rec_tag_idf(p_tag text)
RETURNS double precision
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT ln(1.0 + (SELECT count(*) FROM public.recordings)::double precision
                 / (1.0 + (SELECT count(*) FROM public.recordings
                            WHERE tags_norm @> ARRAY[p_tag])));
$$;

-- Quality 0..1.2 from effective bitrate plus a duration sanity band.
-- `resolution` is unpopulated in production, so bitrate stands in for it.
CREATE OR REPLACE FUNCTION public.rec_quality(
  p_filesize bigint,
  p_duration double precision,
  p_sprite_url text
)
RETURNS double precision
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
  SELECT least(1.2,
           least(0.85, (CASE WHEN p_duration > 30 AND p_filesize > 0
                             THEN (p_filesize * 8.0) / p_duration / 2500000.0
                             ELSE 0 END))
         + (CASE WHEN p_duration BETWEEN 240 AND 10800 THEN 0.25 ELSE 0.05 END)
         + (CASE WHEN p_sprite_url IS NOT NULL THEN 0.10 ELSE 0 END));
$$;

REVOKE ALL ON FUNCTION public.rec_quality(bigint, double precision, text) FROM PUBLIC;

-- Catalogue-wide popularity, squashed to 0..1. `viewers` is sparse (0 on most
-- rows) so the curve is deliberately shallow: a recording with 30 viewers is
-- already "as popular as it gets" for ranking purposes.
CREATE OR REPLACE FUNCTION public.rec_popularity(p_viewers integer)
RETURNS double precision
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
  SELECT least(1.0, ln(1.0 + greatest(coalesce(p_viewers, 0), 0)) / ln(60.0));
$$;

REVOKE ALL ON FUNCTION public.rec_popularity(integer) FROM PUBLIC;

-- ───────────────────────────────────────────────────────────────────────────
-- 3. Global recommendations (home rail)
-- ───────────────────────────────────────────────────────────────────────────
-- p_mode:
--   'blend'    – balanced freshness + popularity + quality (default)
--   'trending' – older-but-popular decays slowly
--   'fresh'    – last 21 days, freshness dominates
-- Returns up to 3× p_limit so the worker can drop duplicate performers and
-- still fill the rail. The worker sorts by `score` and diversifies.

CREATE OR REPLACE FUNCTION public.get_recommended_recordings(
  p_limit integer DEFAULT 16,
  p_exclude text[] DEFAULT '{}'::text[],
  p_mode text DEFAULT 'blend'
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
      coalesce(p_exclude, '{}'::text[]) AS exclude_ids
  ),
  constants AS (
    SELECT
      CASE s.mode WHEN 'fresh' THEN 4.0 WHEN 'trending' THEN 60.0 ELSE 21.0 END AS half_life_days,
      CASE s.mode WHEN 'trending' THEN 1.15 WHEN 'fresh' THEN 0.35 ELSE 0.90 END AS popularity_weight
    FROM settings AS s
  ),
  pool AS (
    SELECT
      r.*,
      greatest(0.0, extract(epoch FROM (now() - r."timestamp")) / 86400.0) AS age_days
    FROM public.recordings AS r
    CROSS JOIN settings AS s
    WHERE r.thumbnail_url IS NOT NULL
      AND r.id::text <> ALL (s.exclude_ids)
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
      ) AS computed_score
    FROM pool AS p
    CROSS JOIN constants AS c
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

GRANT EXECUTE ON FUNCTION public.get_recommended_recordings(integer, text[], text)
  TO anon, authenticated, service_role;

-- ───────────────────────────────────────────────────────────────────────────
-- 4. Related recordings (watch page + up-next)
-- ───────────────────────────────────────────────────────────────────────────
-- Same performer OR shared normalised tags, IDF-weighted. When the current
-- recording has no tags (56% of the catalogue) the pool is the performer's
-- other recordings plus recent items in the same gender/duration band.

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
        + CASE WHEN cur.username IS NOT NULL AND p.username = cur.username THEN 2.4 ELSE 0 END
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

GRANT EXECUTE ON FUNCTION public.get_related_recordings(uuid, integer, text[])
  TO anon, authenticated, service_role;

-- ───────────────────────────────────────────────────────────────────────────
-- 5. Similar performers (performer page rail)
-- ───────────────────────────────────────────────────────────────────────────
-- Jaccard-ish overlap of each performer's normalised tag profile, IDF-weighted.

CREATE OR REPLACE FUNCTION public.get_similar_performers(
  p_username text,
  p_limit integer DEFAULT 8
)
RETURNS TABLE (
  username text,
  recording_count bigint,
  shared_tags bigint,
  score double precision,
  latest_thumbnail text,
  sprite_url text,
  pick_id uuid,
  latest_timestamp timestamp with time zone
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  WITH target AS (
    SELECT coalesce(array_agg(DISTINCT t.tag), '{}'::text[]) AS tags
    FROM public.recordings AS r
    CROSS JOIN LATERAL unnest(coalesce(r.tags_norm, '{}'::text[])) AS t(tag)
    WHERE r.username = p_username
  ),
  catalogue AS (
    SELECT count(*)::double precision AS n FROM public.recordings
  ),
  -- One IDF per target tag (not per performer × tag).
  tag_idf AS MATERIALIZED (
    SELECT
      tg.tag,
      ln(1.0 + c.n / (1.0 + (
        SELECT count(*) FROM public.recordings AS r2
        WHERE r2.tags_norm @> ARRAY[tg.tag]
      ))) AS idf
    FROM unnest((SELECT tags FROM target)) AS tg(tag)
    CROSS JOIN catalogue AS c
  ),
  -- `tags_norm && target.tags` lets the GIN index skip performers with no
  -- overlap instead of unnesting the whole catalogue.
  profile_tags AS (
    SELECT DISTINCT r.username, t.tag
    FROM public.recordings AS r
    CROSS JOIN target
    CROSS JOIN LATERAL unnest(coalesce(r.tags_norm, '{}'::text[])) AS t(tag)
    JOIN tag_idf AS ti ON ti.tag = t.tag
    WHERE r.username IS NOT NULL
      AND r.username <> p_username
      AND r.tags_norm && target.tags
  ),
  counts AS (
    SELECT r.username, count(*)::bigint AS recording_count
    FROM public.recordings AS r
    WHERE r.username IS NOT NULL
    GROUP BY r.username
  ),
  overlap AS (
    SELECT
      pt.username,
      count(*)::bigint AS shared_tags,
      coalesce(sum(ti.idf), 0.0) AS weight
    FROM profile_tags AS pt
    JOIN tag_idf AS ti ON ti.tag = pt.tag
    GROUP BY pt.username
    UNION ALL
    -- A performer with no tags at all has no similarity profile. Rather than
    -- return an empty rail, fall back to the catalogue's most prolific
    -- performers (still content-derived, still global).
    SELECT c.username, 0::bigint, 0.0
    FROM counts AS c
    WHERE NOT EXISTS (SELECT 1 FROM target WHERE cardinality(target.tags) > 0)
  ),
  best AS (
    SELECT DISTINCT ON (r.username)
      r.username, r.thumbnail_url, r.sprite_url, r.id, r."timestamp"
    FROM public.recordings AS r
    JOIN (SELECT DISTINCT o.username FROM overlap AS o) AS cand
      ON cand.username = r.username
    WHERE r.thumbnail_url IS NOT NULL
    ORDER BY r.username, r."timestamp" DESC NULLS LAST, r.id DESC
  )
  SELECT
    o.username::text,
    c.recording_count,
    o.shared_tags,
    (o.weight
      + 0.30 * ln(1.0 + c.recording_count)
      + CASE WHEN o.shared_tags > 0 THEN 1.5 ELSE 0 END)::double precision AS score,
    coalesce(b.thumbnail_url, b.sprite_url) AS latest_thumbnail,
    b.sprite_url,
    b.id AS pick_id,
    b."timestamp" AS latest_timestamp
  FROM overlap AS o
  JOIN counts AS c ON c.username = o.username
  JOIN best AS b ON b.username = o.username
  ORDER BY score DESC, o.shared_tags DESC, o.username ASC
  LIMIT greatest(1, least(coalesce(p_limit, 8), 24));
$$;

GRANT EXECUTE ON FUNCTION public.get_similar_performers(text, integer)
  TO anon, authenticated, service_role;

-- ───────────────────────────────────────────────────────────────────────────
-- 6. Browse / tag-page ranking ("Best match" sort)
-- ───────────────────────────────────────────────────────────────────────────
-- Mirrors the public browse filters (tags = ANY overlap, gender/resolution =
-- equality, free text = every token must hit name/title/filename/tag), then
-- ranks by tag overlap + text hits + freshness/popularity/quality instead of
-- raw recency. `total` rides along for pagination.

CREATE OR REPLACE FUNCTION public.get_smart_recordings(
  p_tags text[] DEFAULT '{}'::text[],
  p_gender text DEFAULT NULL,
  p_resolution text DEFAULT NULL,
  p_search text DEFAULT NULL,
  p_limit integer DEFAULT 24,
  p_offset integer DEFAULT 0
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
  score double precision,
  total bigint
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  WITH settings AS (
    SELECT
      greatest(1, least(coalesce(p_limit, 24), 100)) AS limit_n,
      greatest(0, coalesce(p_offset, 0)) AS offset_n,
      public.rec_norm_tags(p_tags) AS norm_tags,
      nullif(btrim(coalesce(p_search, '')), '') AS search_text,
      nullif(btrim(coalesce(p_gender, '')), '') AS gender_filter,
      nullif(btrim(coalesce(p_resolution, '')), '') AS resolution_filter
  ),
  tokens AS (
    SELECT array_agg(DISTINCT lower(tok)) AS list
    FROM settings AS s
    CROSS JOIN LATERAL unnest(string_to_array(replace(s.search_text, '%', ' '), ' ')) AS tok
    WHERE s.search_text IS NOT NULL
      AND btrim(tok) <> ''
      AND length(btrim(tok)) >= 2
  ),
  filtered AS (
    SELECT
      r.*,
      s.norm_tags,
      greatest(0.0, extract(epoch FROM (now() - r."timestamp")) / 86400.0) AS age_days
    FROM public.recordings AS r
    CROSS JOIN settings AS s
    CROSS JOIN tokens AS tk
    WHERE r.thumbnail_url IS NOT NULL
      AND EXISTS (SELECT 1 FROM public.upload_links AS ul WHERE ul.recording_id = r.id)
      AND (s.gender_filter IS NULL OR r.gender = s.gender_filter)
      AND (s.resolution_filter IS NULL OR r.resolution = s.resolution_filter)
      -- Normalised overlap is the fast/indexed path. Tags that normalisation
      -- drops (pure numeric like "18", single chars) fall back to the raw
      -- array so tag URLs never silently widen to the whole catalogue.
      AND (
        cardinality(coalesce(p_tags, '{}'::text[])) = 0
        OR (cardinality(s.norm_tags) > 0 AND r.tags_norm && s.norm_tags)
        OR (cardinality(s.norm_tags) = 0 AND r.tags && p_tags)
      )
      AND (
        s.search_text IS NULL
        OR tk.list IS NULL
        OR NOT EXISTS (
          SELECT 1
          FROM unnest(tk.list) AS token(term)
          WHERE NOT (
            r.username ILIKE '%' || token.term || '%'
            OR coalesce(r.room_title, '') ILIKE '%' || token.term || '%'
            OR r.filename ILIKE '%' || token.term || '%'
            OR r.tags_norm @> ARRAY[token.term]
          )
        )
      )
  ),
  scored AS (
    SELECT
      f.*,
      (
        2.20 * least(
          (SELECT count(*)
           FROM unnest(f.tags_norm) AS shared(tag)
           WHERE shared.tag = ANY (f.norm_tags))::double precision,
          4.0)
        + 1.20 * exp(-f.age_days / 21.0)
        + 0.60 * public.rec_popularity(f.viewers)
        + 0.40 * public.rec_quality(f.filesize, f.duration, f.sprite_url)
      ) AS computed_score,
      count(*) OVER ()::bigint AS total_n
    FROM filtered AS f
  )
  SELECT
    s.id, s.channel_id, s.username, s.filename, s."timestamp", s.room_title,
    s.tags, s.viewers, s.resolution, s.framerate, s.filesize, s.duration,
    s.gender, s.thumbnail_url, s.sprite_url, s.embed_url, s.preview_url,
    s.sprite_vtt_url, s.instance_id, s.created_at, s.updated_at,
    s.computed_score AS score,
    s.total_n AS total
  FROM scored AS s
  ORDER BY s.computed_score DESC, s."timestamp" DESC NULLS LAST, s.id DESC
  LIMIT (SELECT limit_n FROM settings)
  OFFSET (SELECT offset_n FROM settings);
$$;

GRANT EXECUTE ON FUNCTION public.get_smart_recordings(text[], text, text, text, integer, integer)
  TO anon, authenticated, service_role;

NOTIFY pgrst, 'reload schema';
