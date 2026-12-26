import { useQuery } from "@tanstack/react-query";
import { getSupabase } from "@/lib/supabase";
import type { ChineseVideo } from "@/hooks/useChineseVideos";

export type Porna91SortOption = "newest" | "oldest" | "quality";

/** Active 91Porna sections that return results from the current archive.
 *  `ten_minutes` and `twenty_minutes` filter by `duration_seconds` because the
 *  scraper currently stores only `category_id` values `new_update` and `hd`. */
export const PORNA91_SECTIONS = [
  { id: "new_update", cn: "最新更新", en: "Newest" },
  { id: "hd", cn: "高清", en: "HD" },
  { id: "ten_minutes", cn: "十分钟以上", en: "10+ Minutes" },
  { id: "twenty_minutes", cn: "二十分钟以上", en: "20+ Minutes" },
] as const;

const DURATION_FILTER_SECONDS: Record<string, number> = {
  ten_minutes: 600,
  twenty_minutes: 1200,
};

export interface UsePorna91VideosOptions {
  category?: string;
  search?: string;
  sort?: Porna91SortOption;
  limit?: number;
  page?: number;
  includeCount?: boolean;
}

/**
 * Isolated 91Porna source adapter — reads ONLY scraper.chinese_videos rows
 * with source_site='porna91' via the shared chinese RPC family. No union
 * or cross-source reads; the 95da feed stays untouched.
 */
export function usePorna91Videos(options: UsePorna91VideosOptions = {}) {
  const {
    category,
    search,
    sort = "newest",
    limit = 24,
    page = 1,
    includeCount = true,
  } = options;
  const offset = Math.max(0, (page - 1) * limit);
  const queryKey = ["porna91-videos", { category, search, sort, limit, page, includeCount }];

  return useQuery({
    queryKey,
    queryFn: async () => {
      const sb = await getSupabase();
      const rawCategory =
        category && category.toLowerCase() !== "all" ? category.trim() : null;
      const minDuration = rawCategory ? DURATION_FILTER_SECONDS[rawCategory] : undefined;
      const p_category = minDuration ? null : rawCategory;
      const p_search = search && search.trim().length > 0 ? search.trim() : null;

      const rpcParams = {
        p_source_site: "porna91",
        p_content_type: null,
        p_category,
        p_tag: null,
        p_search,
        p_group: null,
      };

      if (minDuration) {
        const itemsResp = await sb.rpc("scraper_get_chinese_videos", {
          ...rpcParams,
          p_sort: sort,
          p_limit: 500,
          p_offset: 0,
        });
        if (itemsResp.error) throw itemsResp.error;
        const allItems = Array.from(
          new Map(((itemsResp.data as ChineseVideo[]) || []).map((v) => [v.id, v])).values(),
        ).filter((v) => (v.duration_seconds || 0) >= minDuration);
        const total = allItems.length;
        const items = allItems.slice(offset, offset + limit);
        return { items, total, page, totalPages: Math.max(1, Math.ceil(total / limit)), limit };
      }

      const [itemsResp, countResp] = await Promise.all([
        sb.rpc("scraper_get_chinese_videos", { ...rpcParams, p_sort: sort, p_limit: limit, p_offset: offset }),
        includeCount ? sb.rpc("scraper_count_chinese_videos", rpcParams) : Promise.resolve({ data: 0, error: null }),
      ]);

      if (itemsResp.error) throw itemsResp.error;
      if (countResp.error) throw countResp.error;

      const rawItems = (itemsResp.data as ChineseVideo[]) || [];
      const items = Array.from(new Map(rawItems.map((v) => [v.id, v])).values());
      const total = Number(countResp.data || 0);
      return { items, total, page, totalPages: Math.max(1, Math.ceil(total / limit)), limit };
    },
    staleTime: 1000 * 60 * 3,
  });
}
