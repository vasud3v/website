import { useQuery } from "@tanstack/react-query";
import { getSupabase } from "@/lib/supabase";
import type { ChineseVideo } from "@/hooks/useChineseVideos";

export type Obaba44SortOption = "newest" | "oldest" | "quality";

/** Obaba44 (obaba44.cc MacCMS) sections mirroring the scraper's verified
 *  category whitelist. All ids return content_type='video' rows. */
export const OBA44_SECTIONS = [
  { id: "12", cn: "国产色情", en: "Domestic" },
  { id: "20", cn: "日本无码", en: "Japan Uncensored" },
  { id: "21", cn: "自拍偷拍", en: "Selfie & Candid" },
  { id: "22", cn: "人妻熟女", en: "Married & Mature" },
  { id: "23", cn: "黑人洋屌", en: "Black Male" },
  { id: "24", cn: "欧美精品", en: "Western Premium" },
  { id: "25", cn: "岛国女优", en: "Island Actresses" },
  { id: "26", cn: "萝莉少女", en: "Loli & Teens" },
  { id: "55", cn: "国产精品", en: "Chinese Premium" },
  { id: "56", cn: "国产直播", en: "Chinese Livestream" },
  { id: "57", cn: "动漫禁漫", en: "Anime & H-Manga" },
  { id: "58", cn: "黑料吃瓜", en: "Scandal & Gossip" },
  { id: "60", cn: "欧美大屌", en: "Western Big Dick" },
  { id: "61", cn: "探花约炮", en: "Tan Hua Hookups" },
  { id: "63", cn: "华语精品", en: "Chinese-Speaking Premium" },
  { id: "64", cn: "乱伦精品", en: "Incest Premium" },
  { id: "65", cn: "学生合集", en: "Student Collection" },
  { id: "69", cn: "卡通动漫", en: "Cartoon Anime" },
  { id: "70", cn: "乱伦中出", en: "Incest Creampie" },
  { id: "71", cn: "传媒原创", en: "Media Original" },
  { id: "72", cn: "口爆颜射", en: "Facial & Creampie" },
  { id: "74", cn: "日本有码", en: "Japan Censored" },
  { id: "75", cn: "中文字幕", en: "Chinese Subtitles" },
  { id: "76", cn: "吃瓜爆料", en: "Gossip Leaks" },
  { id: "77", cn: "角色扮演", en: "Role Play" },
  { id: "78", cn: "淫娃自慰", en: "Masturbation" },
  { id: "80", cn: "日本有码", en: "Japan Censored (alt)" },
  { id: "81", cn: "主播网红", en: "Streamers & Influencers" },
  { id: "84", cn: "韩国直播", en: "Korean Livestream" },
  { id: "86", cn: "日本无码", en: "Japan Uncensored (alt)" },
  { id: "88", cn: "重口调教", en: "Hardcore Training" },
  { id: "89", cn: "户外打野", en: "Outdoor Hunting" },
] as const;

export interface UseObaba44VideosOptions {
  category?: string;
  search?: string;
  sort?: Obaba44SortOption;
  limit?: number;
  page?: number;
  includeCount?: boolean;
}

/**
 * Isolated Obaba44 source adapter — reads ONLY scraper.chinese_videos rows
 * with source_site='obaba44' via the shared chinese RPC family. No union
 * or cross-source reads; every other chinese feed stays untouched.
 */
export function useObaba44Videos(options: UseObaba44VideosOptions = {}) {
  const {
    category,
    search,
    sort = "newest",
    limit = 24,
    page = 1,
    includeCount = true,
  } = options;
  const offset = Math.max(0, (page - 1) * limit);
  const queryKey = ["obaba44-videos", { category, search, sort, limit, page, includeCount }];

  return useQuery({
    queryKey,
    queryFn: async () => {
      const sb = await getSupabase();
      const rawCategory =
        category && category.toLowerCase() !== "all" ? category.trim() : null;
      const p_search = search && search.trim().length > 0 ? search.trim() : null;

      const rpcParams = {
        p_source_site: "obaba44",
        p_content_type: null,
        p_category: rawCategory,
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