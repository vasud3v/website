-- Ensure tanhua911 'newest' sort shows latest scraped/added rows first
-- (matching all other isolated category RPCs: viral_mms, mydesi, spicymms,
-- desi49, indianbfclips, japanese, myanmar, samusar, onlyfans, voyeurhouse,
-- hotscopes*, reallifecamto, chinese, fangsung, studios).

CREATE OR REPLACE FUNCTION public.scraper_get_tanhua911_videos(
    p_source_site text DEFAULT NULL,
    p_region text DEFAULT NULL,
    p_category text DEFAULT NULL,
    p_tag text DEFAULT NULL,
    p_search text DEFAULT NULL,
    p_sort text DEFAULT 'newest',
    p_limit int DEFAULT 24,
    p_offset int DEFAULT 0
)
RETURNS SETOF scraper.tanhua911_videos
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = scraper, public
AS $$
BEGIN
    RETURN QUERY
    SELECT tv.*
    FROM scraper.tanhua911_videos tv
    WHERE (p_source_site IS NULL OR tv.source_site = p_source_site)
      AND (p_region IS NULL OR lower(trim(p_region)) = 'all'
           OR tv.region = trim(p_region)
           OR lower(COALESCE(tv.region_en, '')) = lower(trim(p_region)))
      AND (p_category IS NULL OR lower(trim(p_category)) = 'all' OR tv.categories @> ARRAY[lower(trim(p_category))]
           OR lower(trim(p_category)) = lower(COALESCE(tv.region_en, ''))
           OR tv.region = trim(p_category))
      AND (p_tag IS NULL OR lower(trim(p_tag)) = 'all' OR tv.tags @> ARRAY[trim(p_tag)] OR tv.tags @> ARRAY[lower(trim(p_tag))])
      AND (p_search IS NULL OR tv.title ILIKE '%' || trim(p_search) || '%'
           OR tv.title_en ILIKE '%' || trim(p_search) || '%')
      AND tv.status = 'active'
      AND (tv.full_video_url IS NOT NULL AND tv.full_video_url <> '')
    ORDER BY
        CASE WHEN p_sort = 'newest' THEN tv.scraped_at END DESC NULLS LAST,
        CASE WHEN p_sort = 'quality' THEN tv.quality_score END DESC NULLS LAST,
        CASE WHEN p_sort = 'oldest' THEN tv.scraped_at END ASC NULLS LAST,
        tv.scraped_at DESC,
        tv.id DESC
    LIMIT p_limit
    OFFSET p_offset;
END;
$$;

GRANT EXECUTE ON FUNCTION public.scraper_get_tanhua911_videos(text, text, text, text, text, text, int, int) TO anon, authenticated, service_role;
