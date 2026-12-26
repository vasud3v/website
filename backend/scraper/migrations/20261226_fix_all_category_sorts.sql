-- Fix sorting across all category RPCs audited live on 2026-12-26:
--   * newest  -> scraped_at DESC NULLS LAST  (latest scraped & added first)
--   * oldest  -> scraped_at ASC  NULLS LAST  (previously used published_at,
--                which is NULL on many rows and fell through to scraped_at DESC,
--                making oldest return the exact same rows as newest!)
--   * longest -> duration_seconds DESC NULLS LAST (was completely missing from
--                onlyfans and voyeurhouse/hotscopes*/reallifecamto RPCs!)
--   * views   -> views_count DESC NULLS LAST
--   * rating  -> rating_score DESC NULLS LAST
--   * quality -> quality_score DESC NULLS LAST
--   * tie-break -> scraped_at DESC, id DESC

-- 1. OnlyFans
CREATE OR REPLACE FUNCTION public.scraper_get_onlyfans_videos(
    p_source_site text DEFAULT NULL,
    p_tag text DEFAULT NULL,
    p_category text DEFAULT NULL,
    p_search text DEFAULT NULL,
    p_sort text DEFAULT 'newest',
    p_limit int DEFAULT 24,
    p_offset int DEFAULT 0
)
RETURNS SETOF scraper.onlyfans_videos
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = scraper, public
AS $$
BEGIN
    RETURN QUERY
    SELECT ov.*
    FROM scraper.onlyfans_videos ov
    WHERE (p_source_site IS NULL OR ov.source_site = p_source_site)
      AND (p_tag IS NULL OR lower(trim(p_tag)) = 'all' OR ov.tags @> ARRAY[lower(trim(p_tag))] OR ov.actors @> ARRAY[trim(p_tag)])
      AND (p_category IS NULL OR lower(trim(p_category)) = 'all' OR ov.categories @> ARRAY[lower(trim(p_category))])
      AND (p_search IS NULL OR ov.title ILIKE '%' || trim(p_search) || '%')
      AND ov.status = 'active'
      AND (ov.full_video_url IS NOT NULL AND ov.full_video_url <> '')
    ORDER BY
        CASE WHEN p_sort = 'newest' THEN ov.scraped_at END DESC NULLS LAST,
        CASE WHEN p_sort = 'views' THEN ov.views_count END DESC NULLS LAST,
        CASE WHEN p_sort = 'rating' THEN ov.rating_score END DESC NULLS LAST,
        CASE WHEN p_sort = 'longest' THEN ov.duration_seconds END DESC NULLS LAST,
        CASE WHEN p_sort = 'oldest' THEN ov.scraped_at END ASC NULLS LAST,
        CASE WHEN p_sort = 'quality' THEN ov.quality_score END DESC NULLS LAST,
        ov.scraped_at DESC,
        ov.id DESC
    LIMIT p_limit
    OFFSET p_offset;
END;
$$;
GRANT EXECUTE ON FUNCTION public.scraper_get_onlyfans_videos(text, text, text, text, text, int, int) TO anon, authenticated, service_role;

-- 2. Japanese
CREATE OR REPLACE FUNCTION public.scraper_get_japanese_videos(
    p_source_site text DEFAULT NULL,
    p_tag text DEFAULT NULL,
    p_category text DEFAULT NULL,
    p_search text DEFAULT NULL,
    p_sort text DEFAULT 'newest',
    p_limit int DEFAULT 24,
    p_offset int DEFAULT 0
)
RETURNS SETOF scraper.japanese_videos
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = scraper, public
AS $$
    SELECT * FROM scraper.japanese_videos
    WHERE (p_source_site IS NULL OR source_site = p_source_site)
      AND (
          p_category IS NULL
          OR lower(trim(p_category)) IN ('all', 'japanese')
          OR lower(trim(p_category)) = ANY(categories)
          OR replace(lower(trim(p_category)), ' ', '-') = ANY(categories)
      )
      AND (
          p_tag IS NULL
          OR lower(trim(p_tag)) = 'all'
          OR lower(trim(p_tag)) = ANY(tags)
          OR replace(lower(trim(p_tag)), ' ', '-') = ANY(tags)
          OR lower(trim(p_tag)) = ANY(categories)
          OR replace(lower(trim(p_tag)), ' ', '-') = ANY(categories)
          OR lower(replace(array_to_string(tags, ' '), '-', ' ')) LIKE '%' || lower(replace(trim(p_tag), '-', ' ')) || '%'
      )
      AND (
          p_search IS NULL
          OR trim(p_search) = ''
          OR NOT EXISTS (
              SELECT 1
              FROM unnest(string_to_array(trim(regexp_replace(lower(p_search), '\s+', ' ', 'g')), ' ')) AS word
              WHERE word <> ''
                AND NOT (
                  lower(title) LIKE '%' || word || '%'
                  OR lower(replace(array_to_string(tags, ' '), '-', ' ')) LIKE '%' || word || '%'
                  OR lower(array_to_string(tags, ' ')) LIKE '%' || word || '%'
                  OR lower(array_to_string(categories, ' ')) LIKE '%' || word || '%'
                  OR lower(coalesce(array_to_string(actors, ' '), '')) LIKE '%' || word || '%'
                )
          )
      )
    ORDER BY
      CASE WHEN p_sort = 'newest' THEN scraped_at END DESC NULLS LAST,
      CASE WHEN p_sort = 'views' THEN views_count END DESC NULLS LAST,
      CASE WHEN p_sort = 'rating' THEN rating_score END DESC NULLS LAST,
      CASE WHEN p_sort = 'longest' THEN duration_seconds END DESC NULLS LAST,
      CASE WHEN p_sort = 'oldest' THEN scraped_at END ASC NULLS LAST,
      scraped_at DESC,
      id DESC
    LIMIT p_limit OFFSET p_offset;
$$;
GRANT EXECUTE ON FUNCTION public.scraper_get_japanese_videos(text, text, text, text, text, int, int) TO anon, authenticated, service_role;

-- 3. Voyeur House + all 4 AVS isolated sites
DO $$
DECLARE
    tbl text;
    fn  text;
BEGIN
    FOREACH tbl IN ARRAY ARRAY[
        'voyeurhouse_videos',
        'hotscopesvoyeurhouse_videos',
        'reallifecamto_videos',
        'hotscopesspygasm_videos',
        'hotscopesreallifecam_videos'
    ] LOOP
        fn := 'scraper_get_' || tbl;
        EXECUTE format($sql$
            CREATE OR REPLACE FUNCTION public.%I(
                p_source_site text DEFAULT NULL,
                p_tag text DEFAULT NULL,
                p_category text DEFAULT NULL,
                p_search text DEFAULT NULL,
                p_sort text DEFAULT 'newest',
                p_limit int DEFAULT 24,
                p_offset int DEFAULT 0
            )
            RETURNS SETOF scraper.%I
            LANGUAGE plpgsql
            STABLE
            SECURITY DEFINER
            SET search_path = scraper, public
            AS $fn$
            BEGIN
                RETURN QUERY
                SELECT vv.*
                FROM scraper.%I vv
                WHERE (p_source_site IS NULL OR lower(trim(p_source_site)) = 'all' OR vv.source_site = p_source_site)
                  AND (p_tag IS NULL OR lower(trim(p_tag)) = 'all' OR vv.tags @> ARRAY[lower(trim(p_tag))] OR vv.actors @> ARRAY[trim(p_tag)])
                  AND (p_category IS NULL OR lower(trim(p_category)) = 'all' OR vv.categories @> ARRAY[lower(trim(p_category))])
                  AND (p_search IS NULL OR vv.title ILIKE '%%' || trim(p_search) || '%%')
                  AND vv.status = 'active'
                  AND (vv.full_video_url IS NOT NULL AND vv.full_video_url <> '')
                ORDER BY
                    CASE WHEN p_sort = 'newest' THEN vv.scraped_at END DESC NULLS LAST,
                    CASE WHEN p_sort = 'views' THEN vv.views_count END DESC NULLS LAST,
                    CASE WHEN p_sort = 'rating' THEN vv.rating_score END DESC NULLS LAST,
                    CASE WHEN p_sort = 'longest' THEN vv.duration_seconds END DESC NULLS LAST,
                    CASE WHEN p_sort = 'oldest' THEN vv.scraped_at END ASC NULLS LAST,
                    CASE WHEN p_sort = 'quality' THEN vv.quality_score END DESC NULLS LAST,
                    vv.scraped_at DESC,
                    vv.id DESC
                LIMIT p_limit
                OFFSET p_offset;
            END;
            $fn$;
        $sql$, fn, tbl, tbl);
        EXECUTE format('GRANT EXECUTE ON FUNCTION public.%I(text, text, text, text, text, int, int) TO anon, authenticated, service_role', fn);
    END LOOP;
END;
$$;
