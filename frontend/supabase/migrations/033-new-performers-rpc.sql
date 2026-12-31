-- 033-new-performers-rpc.sql
--
-- Returns newly added performers in the database, ordered by their first
-- recording's created_at (first_seen DESC) rather than latest_timestamp, so
-- the homepage "New Performers" shelf showcases brand-new creators instead of
-- repeating the Recent videos feed.

CREATE OR REPLACE FUNCTION public.get_new_performers(p_limit integer DEFAULT 24)
RETURNS TABLE (
  username text,
  recording_count bigint,
  gender text,
  latest_timestamp timestamptz,
  first_seen timestamptz,
  latest_thumbnail text,
  sprite_url text,
  pick_id uuid
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  WITH active_recordings AS MATERIALIZED (
    SELECT
      r.id,
      r.username,
      r.gender::text AS gender,
      r."timestamp",
      r.created_at,
      r.thumbnail_url,
      r.sprite_url,
      (
        r.thumbnail_url IS NOT NULL
        AND (
          regexp_replace(
            lower(split_part(split_part(r.thumbnail_url, '://', 2), '/', 1)),
            ':[0-9]+$',
            ''
          ) = 'pixhost.to'
          OR regexp_replace(
            lower(split_part(split_part(r.thumbnail_url, '://', 2), '/', 1)),
            ':[0-9]+$',
            ''
          ) LIKE '%.pixhost.to'
        )
      ) AS is_proxied_thumbnail
    FROM public.linked_recordings AS r
    WHERE r.username IS NOT NULL
      AND r.username <> ''
      AND r.thumbnail_url IS NOT NULL
  ),
  performer_agg AS (
    SELECT
      username,
      count(*)::bigint AS recording_count,
      (array_agg(gender ORDER BY "timestamp" DESC NULLS LAST, id DESC)
        FILTER (WHERE gender IS NOT NULL))[1] AS gender,
      max("timestamp") AS latest_timestamp,
      min(created_at) AS first_seen
    FROM active_recordings
    GROUP BY username
  ),
  preferred_rows AS (
    SELECT DISTINCT ON (username)
      username,
      id,
      thumbnail_url,
      sprite_url
    FROM active_recordings
    ORDER BY
      username,
      CASE
        WHEN is_proxied_thumbnail THEN 0
        WHEN thumbnail_url IS NOT NULL THEN 1
        WHEN sprite_url IS NOT NULL THEN 2
        ELSE 3
      END,
      "timestamp" DESC NULLS LAST,
      id DESC
  ),
  latest_rows AS (
    SELECT DISTINCT ON (username)
      username,
      sprite_url
    FROM active_recordings
    ORDER BY username, "timestamp" DESC NULLS LAST, id DESC
  )
  SELECT
    a.username,
    a.recording_count,
    a.gender,
    a.latest_timestamp,
    a.first_seen,
    coalesce(p.thumbnail_url, p.sprite_url) AS latest_thumbnail,
    coalesce(p.sprite_url, l.sprite_url) AS sprite_url,
    p.id AS pick_id
  FROM performer_agg AS a
  JOIN preferred_rows AS p USING (username)
  LEFT JOIN latest_rows AS l USING (username)
  ORDER BY a.first_seen DESC NULLS LAST, a.username ASC
  LIMIT GREATEST(1, LEAST(coalesce(p_limit, 24), 100));
$$;

GRANT EXECUTE ON FUNCTION public.get_new_performers(integer) TO anon, authenticated, service_role;
