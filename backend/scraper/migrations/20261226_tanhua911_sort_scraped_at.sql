-- Ensure tanhua911 'newest' / 'oldest' sort by scraped_at (matching all other
-- isolated category RPCs). Parameter signature matches useTanhua911Videos.ts:
-- (p_source_site, p_content_type, p_category, p_tag, p_search, p_sort, p_limit, p_offset).

CREATE OR REPLACE FUNCTION public.scraper_get_tanhua911_videos(
    p_source_site text DEFAULT NULL,
    p_content_type text DEFAULT NULL,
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
      AND (p_content_type IS NULL OR lower(trim(p_content_type)) = 'all' OR lower(COALESCE(tv.content_type, '')) = lower(trim(p_content_type)))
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
