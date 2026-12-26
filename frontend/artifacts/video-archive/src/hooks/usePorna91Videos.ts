import { useQuery } from "@tanstack/react-query";
import { getSupabase } from "@/lib/supabase";
import type { ChineseVideo } from "@/hooks/useChineseVideos";

export type Porna91SortOption = "newest" | "oldest" | "quality";

/** Listing categories scraped from 91porna.com (mirrors the scraper's
 *  categories dict in backend/scraper/categories/chinese/sources/porna91.py). */
export const PORNA91_SECTIONS = [
  { id: "new_update", cn: "最新更新", en: "Newest" },
  { id: "original", cn: "国产原创", en: "Chinese Original" },
  { id: "now_month_hot", cn: "本月热门", en: "This Month Hot" },
  { id: "month_hot", cn: "月度热门", en: "Monthly Hot" },
  { id: "now_hot", cn: "实时热门", en: "Trending Now" },
  { id: "play", cn: "正在播放", en: "Now Playing" },
  { id: "now_month_comment", cn: "本月评论", en: "Most Commented" },
  { id: "now_month_collect", cn: "本月收藏", en: "Most Collected" },
  { id: "hd", cn: "高清", en: "HD" },
  { id: "ten_minutes", cn: "十分钟以上", en: "10+ Minutes" },
  { id: "twenty_minutes", cn: "二十分钟以上", en: "20+ Minutes" },
  { id: "max_collect", cn: "大合集", en: "Mega Collections" },
] as const;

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
      const p_category =
        category && category.toLowerCase() !== "all" ? category.trim() : null;
      const p_search = search && search.trim().length > 0 ? search.trim() : null;

      const rpcParams = {
        p_source_site: "porna91",
        p_content_type: null,
        p_category,
        p_tag: null,
        p_search,
        p_group: null,
      };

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
