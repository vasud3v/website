import { useState, useEffect, useCallback } from "react";
import { useLocation, useParams, Link, useSearch } from "wouter";
import { getSavedPaginationProgress, savePaginationProgress } from "@/lib/pagination-progress";
import { Layout } from "@/components/Layout";
import {
  useChineseVideos,
  CHINESE_GROUPS,
  CHINESE_GROUP_LABELS,
  CHINESE_ZONES,
  CHINESE_SITES,
  CHINESE_SITE_LABELS,
  isChineseGroup,
  isChineseSite,
  type ChineseGroup,
  type ChineseSortOption,
} from "@/hooks/useChineseVideos";
import { ChineseCard, ChineseCardSkeleton } from "@/components/ChineseCard";
import StudiosFeed from "@/pages/StudiosFeed";
import FangsungFeed from "@/pages/FangsungFeed";
import Tanhua911Feed from "@/pages/Tanhua911Feed";
import Porna91Feed from "@/pages/Porna91Feed";
import Obaba44Feed from "@/pages/Obaba44Feed";
import { AppPagination } from "@/components/ui/app-pagination";
import {
  Sparkle,
  MagnifyingGlass,
  X,
  CaretDown,
  Funnel,
  FilmStrip,
  ArrowClockwise,
  Broadcast,
  Magnet,
} from "@phosphor-icons/react";

const SORT_OPTIONS: { id: ChineseSortOption; label: string }[] = [
  { id: "newest", label: "Newest First" },
  { id: "oldest", label: "Oldest First" },
  { id: "quality", label: "Highest Quality" },
];

const TYPE_FILTERS = [
  { id: "all", label: "All" },
  { id: "video", label: "Videos" },
  { id: "torrent", label: "Magnets" },
] as const;

/** Zones visible for the active group (all 37 when no group is selected). */
function zonesForGroup(group: string) {
  if (group === "all") return CHINESE_ZONES;
  return CHINESE_ZONES.filter((z) => z.group === group);
}

const ITEMS_PER_PAGE = 24;

/** Multi-source hub — mirrors the OnlyFans category: `/chinese` shows the
 *  source chooser, `/chinese/:site` renders that website's own feed with its
 *  own database, filters, and video routes. */
export default function ChineseFeed() {
  const { site: routeSite } = useParams<{ site: string }>();
  const site = isChineseSite(routeSite) ? routeSite : undefined;

  if (!site) {
    return (
      <Layout>
        <div className="min-h-screen bg-background text-foreground pb-20">
          <section className="border-b border-border/40 bg-gradient-to-b from-amber-950/20 via-background to-background py-10 px-4 sm:px-6 lg:px-8">
            <div className="max-w-7xl mx-auto space-y-3">
              <span className="text-xs font-semibold uppercase tracking-wider text-amber-400">Chinese</span>
              <h1 className="text-2xl sm:text-3xl font-extrabold tracking-tight">Choose a website</h1>
              <p className="text-sm text-muted-foreground max-w-2xl">
                Each website has its own section, database, and video routes — same layout as the other multi-source
                categories.
              </p>
            </div>
          </section>
          <section aria-label="Chinese websites" className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
              {CHINESE_SITES.map((s) => (
                <Link key={s} href={`/chinese/${s}`}>
                  <span className="block h-full rounded-2xl border border-border/50 bg-card/60 p-5 hover:border-amber-500/50 hover:bg-card transition-colors cursor-pointer">
                    <span className="block text-base font-semibold text-foreground">{CHINESE_SITE_LABELS[s]}</span>
                    <span className="block mt-2 text-xs text-muted-foreground">Open this website section</span>
                  </span>
                </Link>
              ))}
            </div>
          </section>
        </div>
      </Layout>
    );
  }

  if (site === "fangsung") return <FangsungFeed />;
  if (site === "tanhua911") return <Tanhua911Feed />;
  if (site === "porna91") return <Porna91Feed />;
  if (site === "obaba44") return <Obaba44Feed />;
  if (site === "madouer" || site === "dasj91" || site === "madouhd") return <StudiosFeed site={site} />;
  return <Chinese95daFeed />;
}

function Chinese95daFeed() {
  const [, setLocation] = useLocation();
  const searchString = useSearch();

  const queryParams = new URLSearchParams(searchString);
  const initialGroup = queryParams.get("group") || "all";
  const initialType = queryParams.get("type") || "all";
  const initialCategory = queryParams.get("cat") || "all";
  const savedChinesePage = getSavedPaginationProgress("chinese_95da");
  const initialPage = queryParams.has("page")
    ? Math.max(1, Number.parseInt(queryParams.get("page") || "1", 10) || 1)
    : (savedChinesePage > 1 ? savedChinesePage : 1);
  const initialSort = (queryParams.get("sort") as ChineseSortOption) || "newest";
  const initialSearch = queryParams.get("q") || "";

  const [activeGroup, setActiveGroup] = useState<string>(initialGroup);
  const [activeType, setActiveType] = useState<string>(initialType);
  const [activeCategory, setActiveCategory] = useState<string>(initialCategory);
  const [currentPage, setCurrentPage] = useState<number>(initialPage);
  const [activeSort, setActiveSort] = useState<ChineseSortOption>(initialSort);
  const [searchQuery, setSearchQuery] = useState<string>(initialSearch);
  const [debouncedSearch, setDebouncedSearch] = useState<string>(initialSearch);
  const [sortOpen, setSortOpen] = useState(false);

  const updateUrl = useCallback(
    (group: string, type: string, cat: string, page: number, sort: ChineseSortOption, search: string) => {
      const params = new URLSearchParams();
      if (group !== "all") params.set("group", group);
      if (type !== "all") params.set("type", type);
      if (cat !== "all") params.set("cat", cat);
      if (page > 1) params.set("page", page.toString());
      if (sort !== "newest") params.set("sort", sort);
      if (search) params.set("q", search);
      const queryString = params.toString();
      setLocation(`/chinese/95da${queryString ? `?${queryString}` : ""}`, { replace: true });
    },
    [setLocation]
  );

  useEffect(() => {
    savePaginationProgress("chinese_95da", currentPage);
  }, [currentPage]);

  // Sync state if URL query params change externally (browser back/forward)
  useEffect(() => {
    const params = new URLSearchParams(searchString);
    const rawP = Number.parseInt(params.get("page") || "1", 10);
    const p = Number.isFinite(rawP) && rawP > 0 ? rawP : 1;
    if (p > 0 && p !== currentPage) {
      setCurrentPage(p);
    }
  }, [searchString]);

  useEffect(() => {
    const timer = setTimeout(() => {
      if (searchQuery !== debouncedSearch) {
        setDebouncedSearch(searchQuery);
        setCurrentPage(1);
        savePaginationProgress("chinese_95da", 1);
      }
    }, 350);
    return () => clearTimeout(timer);
  }, [searchQuery, debouncedSearch]);

  useEffect(() => {
    updateUrl(activeGroup, activeType, activeCategory, currentPage, activeSort, debouncedSearch);
  }, [activeGroup, activeType, activeCategory, currentPage, activeSort, debouncedSearch, updateUrl]);

  const { data, isLoading, isError, refetch } = useChineseVideos({
    group: isChineseGroup(activeGroup) ? activeGroup : undefined,
    contentType: activeType === "video" || activeType === "torrent" ? activeType : undefined,
    category: activeCategory !== "all" ? activeCategory : undefined,
    search: debouncedSearch || undefined,
    sort: activeSort,
    limit: ITEMS_PER_PAGE,
    page: currentPage,
  });

  const videos = data?.items || [];
  const totalCount = data?.total || 0;
  const totalPages = data?.totalPages || 1;

  return (
    <Layout>
      <div className="min-h-screen bg-background text-foreground pb-20">
        <div className="relative border-b border-border/40 bg-gradient-to-b from-amber-950/20 via-background to-background py-8 px-4 sm:px-6 lg:px-8">
          <div className="max-w-7xl mx-auto space-y-4">
            <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4">
              <div>
                <div className="flex items-center gap-2 mb-1.5">
                  <span className="px-2.5 py-0.5 rounded-full text-xs font-semibold bg-amber-500/15 text-amber-400 border border-amber-500/30 flex items-center gap-1.5">
                    <Broadcast size={13} weight="fill" className="text-amber-400" />
                    <span>Isolated Category Database</span>
                  </span>
                </div>
                <h1 className="text-2xl sm:text-3xl font-extrabold tracking-tight text-foreground">
                  Chinese &amp; Asian Leaks
                </h1>
                <p className="text-sm text-muted-foreground mt-1 max-w-2xl">
                  Full archive from the 95da network — Chinese amateur leaks and western magnets. Every subcategory is
                  isolated with its own stream or magnet data.
                </p>
              </div>
              <div className="flex items-center gap-3">
                <div className="px-3 py-1.5 rounded-xl bg-card border border-border/50 text-right">
                  <div className="text-xs text-muted-foreground">Indexed Items</div>
                  <div className="text-lg font-bold text-amber-400">
                    {totalCount > 0 ? totalCount.toLocaleString() : "..."}
                  </div>
                </div>
              </div>
            </div>

            {/* Website sections (multi-source nav) */}
            <nav aria-label="Chinese websites" className="flex items-center gap-2 overflow-x-auto pt-1 pb-1">
              <Link href="/chinese">
                <span className="shrink-0 px-3 py-1.5 rounded-lg text-xs font-medium bg-card/60 text-muted-foreground hover:text-foreground border border-border/40 cursor-pointer">
                  All websites
                </span>
              </Link>
              {CHINESE_SITES.map((s) => (
                <Link key={s} href={`/chinese/${s}`} aria-current={s === "95da" ? "page" : undefined}>
                  <span className={`shrink-0 px-3 py-1.5 rounded-lg text-xs font-medium border cursor-pointer ${s === "95da" ? "bg-amber-500 text-white border-amber-500" : "bg-card/60 text-muted-foreground hover:text-foreground border-border/40"}`}>
                    {CHINESE_SITE_LABELS[s]}
                  </span>
                </Link>
              ))}
            </nav>

            {/* Group tabs */}
            <nav aria-label="Chinese category groups" className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pt-1 pb-1">
              <button
                onClick={() => {
                  setActiveGroup("all");
                  setActiveCategory("all");
                  setCurrentPage(1);
                }}
                className={`px-3 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap transition-all cursor-pointer ${
                  activeGroup === "all"
                    ? "bg-amber-500 text-white font-semibold shadow-sm shadow-amber-500/20"
                    : "bg-card/60 text-muted-foreground hover:text-foreground hover:bg-card border border-border/40"
                }`}
              >
                All Groups
              </button>
              {CHINESE_GROUPS.map((g) => (
                <button
                  key={g}
                  onClick={() => {
                    setActiveGroup(g);
                    setActiveCategory("all");
                    setCurrentPage(1);
                  }}
                  aria-current={activeGroup === g ? "page" : undefined}
                  className={`px-3 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap transition-all cursor-pointer ${
                    activeGroup === g
                      ? "bg-amber-500 text-white font-semibold shadow-sm shadow-amber-500/20"
                      : "bg-card/60 text-muted-foreground hover:text-foreground hover:bg-card border border-border/40"
                  }`}
                >
                  {CHINESE_GROUP_LABELS[g]}
                </button>
              ))}
            </nav>

            {/* Zone (subcategory) chips — each zone is isolated by its own category_id */}
            <nav
              aria-label="Chinese zones"
              className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pt-1 pb-1"
            >
              <button
                onClick={() => {
                  setActiveCategory("all");
                  setCurrentPage(1);
                }}
                className={`px-3 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap transition-all cursor-pointer ${
                  activeCategory === "all"
                    ? "bg-secondary/70 text-foreground font-semibold border border-border/60"
                    : "bg-card/60 text-muted-foreground hover:text-foreground hover:bg-card border border-border/40"
                }`}
              >
                All Zones
              </button>
              {zonesForGroup(activeGroup).map((z) => {
                const active = activeCategory === z.id;
                return (
                  <button
                    key={z.id}
                    onClick={() => {
                      setActiveCategory(z.id);
                      setCurrentPage(1);
                    }}
                    aria-current={active ? "true" : undefined}
                    title={`${z.en} (${z.contentType === "torrent" ? "magnet" : "video"})`}
                    className={`px-3 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap transition-all cursor-pointer inline-flex items-center gap-1.5 ${
                      active
                        ? "bg-sky-500/20 text-sky-300 font-semibold border border-sky-500/40"
                        : "bg-card/60 text-muted-foreground hover:text-foreground hover:bg-card border border-border/40"
                    }`}
                  >
                    {z.contentType === "torrent" && <Magnet size={11} weight="fill" className="opacity-70" />}
                    {z.en}
                  </button>
                );
              })}
            </nav>

            <div className="flex flex-col sm:flex-row gap-3 pt-2">
              <div className="relative flex-1">
                <MagnifyingGlass size={16} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-muted-foreground" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  aria-label="Search Chinese videos"
                  placeholder="Search title..."
                  className="w-full pl-10 pr-9 py-2 rounded-xl bg-card/60 border border-border/50 text-sm placeholder:text-muted-foreground/60 focus:outline-none focus:border-amber-500 focus:ring-1 focus:ring-amber-500 transition-all"
                />
                {searchQuery && (
                  <button onClick={() => setSearchQuery("")} aria-label="Clear search" className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground">
                    <X size={14} />
                  </button>
                )}
              </div>

              {/* Content type filter */}
              <div className="flex items-center gap-1.5" role="group" aria-label="Content type filter">
                {TYPE_FILTERS.map((t) => (
                  <button
                    key={t.id}
                    onClick={() => {
                      setActiveType(t.id);
                      setCurrentPage(1);
                    }}
                    className={`px-3 py-2 rounded-xl text-xs font-medium flex items-center gap-1.5 border transition-colors cursor-pointer ${
                      activeType === t.id
                        ? "bg-amber-500/20 text-amber-300 border-amber-500/40"
                        : "bg-card/60 text-muted-foreground hover:text-foreground border-border/40"
                    }`}
                  >
                    {t.id === "torrent" && <Magnet size={13} />}
                    {t.id === "video" && <Broadcast size={13} />}
                    <span>{t.label}</span>
                  </button>
                ))}
              </div>

              <div className="relative">
                <button
                  onClick={() => setSortOpen(!sortOpen)}
                  aria-expanded={sortOpen}
                  aria-haspopup="menu"
                  className="w-full sm:w-auto px-4 py-2 rounded-xl bg-card/60 border border-border/50 text-sm font-medium flex items-center justify-between gap-2 hover:border-border transition-colors"
                >
                  <span className="flex items-center gap-1.5 text-muted-foreground">
                    <Funnel size={14} />
                    <span>Sort:</span>
                    <span className="text-foreground font-semibold">{SORT_OPTIONS.find((s) => s.id === activeSort)?.label}</span>
                  </span>
                  <CaretDown size={12} className={`transition-transform ${sortOpen ? "rotate-180" : ""}`} />
                </button>
                {sortOpen && (
                  <div className="absolute right-0 mt-1 w-52 rounded-xl bg-popover border border-border/60 shadow-xl py-1 z-30 animate-in fade-in zoom-in-95">
                    {SORT_OPTIONS.map((opt) => (
                      <button
                        key={opt.id}
                        onClick={() => {
                          setActiveSort(opt.id);
                          setSortOpen(false);
                          setCurrentPage(1);
                        }}
                        className={`w-full text-left px-3.5 py-2 text-xs font-medium flex items-center justify-between hover:bg-muted transition-colors ${
                          activeSort === opt.id ? "text-amber-400 font-bold bg-amber-500/10" : "text-foreground"
                        }`}
                      >
                        <span>{opt.label}</span>
                        {activeSort === opt.id && <Sparkle size={13} weight="fill" />}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>

        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pt-8">
          {isLoading ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-5">
              {Array.from({ length: 12 }).map((_, idx) => <ChineseCardSkeleton key={idx} />)}
            </div>
          ) : isError ? (
            <div className="text-center py-20 space-y-4">
              <FilmStrip size={48} className="mx-auto text-muted-foreground/40" />
              <div className="text-base font-semibold text-foreground">Failed to load Chinese category</div>
              <p className="text-xs text-muted-foreground max-w-sm mx-auto">
                Unable to query the isolated Supabase RPC endpoint. Please verify your connection or refresh the page.
              </p>
              <button
                onClick={() => refetch()}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-amber-500 text-white text-xs font-semibold hover:bg-amber-600 transition-colors"
              >
                <ArrowClockwise size={14} />
                <span>Retry</span>
              </button>
            </div>
          ) : videos.length === 0 ? (
            <div className="text-center py-20 space-y-3">
              <FilmStrip size={44} className="mx-auto text-muted-foreground/30" />
              <div className="text-sm font-semibold text-foreground">No items found</div>
              <p className="text-xs text-muted-foreground">Try another search, group or content type filter.</p>
            </div>
          ) : (
            <div className="space-y-8">
              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-5">
                {videos.map((video) => (
                  <ChineseCard key={video.id} video={video} />
                ))}
              </div>
              {totalPages > 1 && (
                <div className="pt-6 border-t border-border/40 flex justify-center">
                  <AppPagination
                    itemsCount={totalCount}
                    itemsPerPage={ITEMS_PER_PAGE}
                    currentPage={currentPage}
                    onPageChange={(p) => {
                      setCurrentPage(p);
                      window.scrollTo({ top: 0, behavior: "smooth" });
                    }}
                  />
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </Layout>
  );
}

// asset-cache-bust: 2026-11-25T2 (poisoned /assets/* immutable entries)

if (typeof window !== "undefined") { (window as unknown as { __chunkBuilds?: Record<string, number> }).__chunkBuilds = { b2: 1 }; }
