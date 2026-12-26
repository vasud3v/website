import { useQuery } from "@tanstack/react-query";
import { getSupabase } from "@/lib/supabase";

export interface Tanhua911Video {
  id: string;
  source_site: string;
  source_post_id: string;
  content_type: "video";
  title: string;
  /** Google-translated English title (may be null for legacy rows). */
  title_en?: string | null;
  slug: string | null;
  detail_url: string;
  full_video_url: string | null;
  video_mime_type: string | null;
  thumbnail_url: string | null;
  clean_thumbnail_url: string | null;
  quality_label: string | null;
  quality_score: number | null;
  duration_formatted: string | null;
  duration_seconds: number | null;
  region: string | null;
  region_en: string | null;
  resolution: string | null;
  tags: string[];
  categories: string[];
  status: string;
  published_at: string | null;
  scraped_at: string;
  raw_payload?: Record<string, unknown>;
}

/** English-first display title with CJK fallback when translation is pending. */
export function tanhua911DisplayTitle(video: Pick<Tanhua911Video, "title" | "title_en">): string {
  const en = (video.title_en || "").trim();
  return en || video.title;
}

/** Category slugs crawled from 911tanhua.com (mirrors scraper categories.py). */
export const TANHUA911_SECTIONS = [
  { id: "tanhua-shipin", cn: "探花视频", en: "Tanhua Videos" },
  { id: "zipai-toupai", cn: "自拍偷拍", en: "Homemade & Candid" },
  { id: "mote-sipai", cn: "模特私拍", en: "Model Shoots" },
  { id: "yanzhi-dingshe", cn: "颜值盯射", en: "Pretty Face" },
  { id: "wangbao-chigua", cn: "网爆吃瓜", en: "Viral Gossip" },
  { id: "jiudian-shexiangtou", cn: "酒店摄像头", en: "Hotel Cam" },
  { id: "sm-tiaojiao", cn: "SM调教", en: "BDSM & Training" },
  { id: "luoliao", cn: "裸聊", en: "Naked Chat" },
  { id: "zhibo-luping", cn: "直播录屏", en: "Live Stream Rec" },
  { id: "zhifu-youhuo", cn: "制服诱惑", en: "Uniform Temptation" },
  { id: "huisuo-anmo", cn: "会所按摩", en: "Club & Massage" },
  { id: "jietou-chaodi", cn: "街头抄底", en: "Street Upskirt" },
  { id: "zhongkou-jiqing", cn: "重口激情", en: "Hardcore Passion" },
  { id: "jietou-dashan", cn: "街头搭讪", en: "Street Pickup" },
  { id: "xingba-tanhua", cn: "杏吧探花", en: "Xingba Tanhua" },
  { id: "dingmei-tanhua", cn: "顶美探花", en: "Dingmei Tanhua" },
] as const;

export type Tanhua911SortOption = "newest" | "oldest" | "quality";

export interface UseTanhua911VideosOptions {
  category?: string;
  tag?: string;
  search?: string;
  sort?: Tanhua911SortOption;
  limit?: number;
  page?: number;
  includeCount?: boolean;
}

/**
 * Isolated 911tanhua category adapter — queries ONLY scraper.tanhua911_videos
 * via its own RPC family. No union or cross-category fallback.
 */
export function useTanhua911Videos(options: UseTanhua911VideosOptions = {}) {
  const {
    category,
    tag,
    search,
    sort = "newest",
    limit = 24,
    page = 1,
    includeCount = true,
  } = options;
  const offset = Math.max(0, (page - 1) * limit);
  const queryKey = ["tanhua911-videos", { category, tag, search, sort, limit, page, includeCount }];

  return useQuery({
    queryKey,
    queryFn: async () => {
      const sb = await getSupabase();
      const p_category =
        category && category.toLowerCase() !== "all" ? category.trim() : null;
      const p_tag = tag && tag.toLowerCase() !== "all" ? tag.trim() : null;
      const p_search = search && search.trim().length > 0 ? search.trim() : null;

      const rpcParams = {
        p_source_site: null,
        p_content_type: null,
        p_category,
        p_tag,
        p_search,
      };

      const [itemsResp, countResp] = await Promise.all([
        sb.rpc("scraper_get_tanhua911_videos", { ...rpcParams, p_sort: sort, p_limit: limit, p_offset: offset }),
        includeCount ? sb.rpc("scraper_count_tanhua911_videos", rpcParams) : Promise.resolve({ data: 0, error: null }),
      ]);

      if (itemsResp.error) throw itemsResp.error;
      if (countResp.error) throw countResp.error;

      const rawItems = (itemsResp.data as Tanhua911Video[]) || [];
      const items = Array.from(new Map(rawItems.map((v) => [v.id, v])).values());
      const total = Number(countResp.data || 0);
      return { items, total, page, totalPages: Math.max(1, Math.ceil(total / limit)), limit };
    },
    staleTime: 1000 * 60 * 3,
  });
}

export function useTanhua911VideoById(id: string | undefined) {
  return useQuery({
    queryKey: ["tanhua911-video-detail", id],
    enabled: Boolean(id),
    queryFn: async (): Promise<Tanhua911Video | null> => {
      if (!id) return null;
      const sb = await getSupabase();
      const { data, error } = await sb.rpc("scraper_get_tanhua911_video_by_id", { p_id: id });
      if (error) throw error;
      const list = (data as Tanhua911Video[]) || [];
      return list.length > 0 ? list[0] : null;
    },
    staleTime: 1000 * 60 * 10,
  });
}
