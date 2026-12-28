import { useState, useEffect, useCallback } from "react";
import { Link, useLocation } from "wouter";
import { Layout } from "@/components/Layout";
import {
  useTanhua911Videos,
  TANHUA911_SECTIONS,
  type Tanhua911SortOption,
} from "@/hooks/useTanhua911Videos";
import { CHINESE_SITES, CHINESE_SITE_LABELS } from "@/hooks/useChineseVideos";
import { Tanhua911Card, Tanhua911CardSkeleton } from "@/components/Tanhua911Card";
import { AppPagination } from "@/components/ui/app-pagination";
import {
  MagnifyingGlass,
  X,
  Funnel,
  CaretDown,
  ArrowClockwise,
  FilmStrip,
  MonitorPlay,
} from "@phosphor-icons/react";
import {
  getSavedPaginationProgress,
  savePaginationProgress,
} from "@/lib/pagination-progress";

const SORT_OPTIONS: { id: Tanhua911SortOption; label: string }[] = [
  { id: "newest", label: "Newest" },
  { id: "oldest", label: "Oldest" },
  { id: "quality", label: "Highest Quality" },
];

const ITEMS_PER_PAGE = 24;
const FEED_KEY = "chinese_tanhua911";
const SAVED_STORAGE_KEY = "tanhua911_saved_videos";

export default function Tanhua911Feed() {
  const [, setLocation] = useLocation();
  const queryParams = new URLSearchParams(
    typeof window !== "undefined" ? window.location.search : "",
  );
  const initialQuery = queryParams.get("q") || "";
  const initialCategory = queryParams.get("cat") || "all";
  const rawUrlPage = Number.parseInt(queryParams.get("page") || "0", 10);
  const urlPage = Number.isFinite(rawUrlPage) && rawUrlPage > 0 ? rawUrlPage : 0;
  const savedPage = getSavedPaginationProgress(FEED_KEY);
  const initialPage = urlPage > 0 ? urlPage : savedPage > 1 ? savedPage : 1;
  const initialSort =
    (queryParams.get("sort") as Tanhua911SortOption) || "newest";

  const [searchQuery, setSearchQuery] = useState(initialQuery);
  const [debouncedSearch, setDebouncedSearch] = useState(initialQuery);
  const [activeCategory, setActiveCategory] = useState(initialCategory);
  const [activeSort, setActiveSort] =
    useState<Tanhua911SortOption>(initialSort);
  const [currentPage, setCurrentPage] = useState(initialPage);
  const [sortOpen, setSortOpen] = useState(false);
  const [savedIds, setSavedIds] = useState<Set<string>>(() => {
    try {
      const stored = localStorage.getItem(SAVED_STORAGE_KEY);
      if (stored) return new Set(JSON.parse(stored));
    } catch {
      // ignore storage errors
    }
    return new Set();
  });

  const syncUrlParams = useCallback(
    (cat: string, page: number, sort: Tanhua911SortOption, search: string) => {
      const params = new URLSearchParams();
      if (search.trim()) params.set("q", search.trim());
      if (cat !== "all") params.set("cat", cat);
      if (sort !== "newest") params.set("sort", sort);
      if (page > 1) params.set("page", String(page));
      const queryString = params.toString();
      setLocation(`/chinese/tanhua911${queryString ? `?${queryString}` : ""}`, {
        replace: true,
      });
    },
    [setLocation],
  );

  useEffect(() => {
    syncUrlParams(activeCategory, currentPage, activeSort, debouncedSearch);
    savePaginationProgress(FEED_KEY, currentPage);
  }, [activeCategory, currentPage, activeSort, debouncedSearch, syncUrlParams]);

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(searchQuery);
      setCurrentPage(1);
    }, 350);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  const toggleSave = useCallback((id: string) => {
    setSavedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      try {
        localStorage.setItem(SAVED_STORAGE_KEY, JSON.stringify(Array.from(next)));
      } catch {
        // ignore storage errors
      }
      return next;
    });
  }, []);

  const { data, isLoading, isError, refetch } = useTanhua911Videos({
    category: activeCategory,
    search: debouncedSearch,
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
                    <MonitorPlay size={13} weight="fill" className="text-amber-400" />
                    <span>Chinese · 911 Tanhua</span>
                  </span>
                </div>
                <h1 className="text-2xl sm:text-3xl font-extrabold tracking-tight text-foreground">
                  911 Tanhua Archive
                </h1>
                <p className="text-sm text-muted-foreground mt-1 max-w-2xl">
                  Isolated streaming archive from 911tanhua.com across 16 categories with live HLS playback resolution.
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

            <nav
              aria-label="Chinese sources"
              className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pt-1"
            >
              <Link href="/chinese">
                <span className="shrink-0 px-3 py-1.5 rounded-lg text-xs font-medium border bg-card/60 text-muted-foreground hover:text-foreground border-border/40 cursor-pointer">
                  All Sources
                </span>
              </Link>
              {CHINESE_SITES.map((s) => (
                <Link
                  key={s}
                  href={`/chinese/${s}`}
                  aria-current={s === "tanhua911" ? "page" : undefined}
                >
                  <span
                    className={`shrink-0 px-3 py-1.5 rounded-lg text-xs font-medium border cursor-pointer ${
                      s === "tanhua911"
                        ? "bg-amber-500 text-white border-amber-500 font-semibold"
                        : "bg-card/60 text-muted-foreground hover:text-foreground border-border/40"
                    }`}
                  >
                    {CHINESE_SITE_LABELS[s]}
                  </span>
                </Link>
              ))}
            </nav>

            <nav
              aria-label="911 Tanhua categories"
              className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pt-1 pb-1"
            >
              <button
                type="button"
                onClick={() => {
                  setActiveCategory("all");
                  setCurrentPage(1);
                  savePaginationProgress(FEED_KEY, 1);
                }}
                className={`px-3 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap transition-all cursor-pointer ${
                  activeCategory === "all"
                    ? "bg-secondary/70 text-foreground font-semibold border border-border/60"
                    : "bg-card/60 text-muted-foreground hover:text-foreground hover:bg-card border border-border/40"
                }`}
              >
                All Categories
              </button>
              {TANHUA911_SECTIONS.map((sec) => {
                const active = activeCategory === sec.id;
                return (
                  <button
                    key={sec.id}
                    type="button"
                    onClick={() => {
                      setActiveCategory(sec.id);
                      setCurrentPage(1);
                      savePaginationProgress(FEED_KEY, 1);
                    }}
                    aria-current={active ? "true" : undefined}
                    title={`${sec.en} (${sec.cn})`}
                    className={`px-3 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap transition-all cursor-pointer ${
                      active
                        ? "bg-sky-500/20 text-sky-300 font-semibold border border-sky-500/40"
                        : "bg-card/60 text-muted-foreground hover:text-foreground hover:bg-card border border-border/40"
                    }`}
                  >
                    {sec.en}
                  </button>
                );
              })}
            </nav>

            <div className="flex flex-col sm:flex-row gap-3 pt-2">
              <div className="relative flex-1">
                <MagnifyingGlass
                  size={16}
                  className="absolute left-3.5 top-1/2 -translate-y-1/2 text-muted-foreground"
                />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  aria-label="Search 911 Tanhua videos"
                  placeholder="Search title..."
                  className="w-full pl-10 pr-9 py-2 rounded-xl bg-card/60 border border-border/50 text-sm placeholder:text-muted-foreground/60 focus:outline-none focus:border-amber-500 focus:ring-1 focus:ring-amber-500 transition-all"
                />
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => setSearchQuery("")}
                    aria-label="Clear search"
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                  >
                    <X size={14} />
                  </button>
                )}
              </div>

              <div className="relative">
                <button
                  type="button"
                  onClick={() => setSortOpen(!sortOpen)}
                  aria-expanded={sortOpen}
                  aria-haspopup="menu"
                  className="w-full sm:w-auto px-4 py-2 rounded-xl bg-card/60 border border-border/50 text-sm font-medium flex items-center justify-between gap-2 hover:border-border transition-colors"
                >
                  <span className="flex items-center gap-1.5 text-muted-foreground">
                    <Funnel size={14} />
                    <span>{SORT_OPTIONS.find((s) => s.id === activeSort)?.label}</span>
                  </span>
                  <CaretDown size={12} className="text-muted-foreground" />
                </button>
                {sortOpen && (
                  <div
                    role="menu"
                    className="absolute right-0 mt-1.5 w-44 rounded-xl bg-card border border-border/60 shadow-xl py-1 z-30"
                  >
                    {SORT_OPTIONS.map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setActiveSort(opt.id);
                          setCurrentPage(1);
                          setSortOpen(false);
                        }}
                        className={`w-full text-left px-3.5 py-2 text-xs font-medium transition-colors ${
                          activeSort === opt.id
                            ? "bg-amber-500/15 text-amber-400 font-semibold"
                            : "text-muted-foreground hover:text-foreground hover:bg-secondary/60"
                        }`}
                      >
                        {opt.label}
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
              {Array.from({ length: 12 }).map((_, idx) => (
                <Tanhua911CardSkeleton key={idx} />
              ))}
            </div>
          ) : isError ? (
            <div className="text-center py-20 space-y-4">
              <FilmStrip size={48} className="mx-auto text-muted-foreground/40" />
              <div className="text-base font-semibold text-foreground">
                Failed to load 911 Tanhua category
              </div>
              <p className="text-xs text-muted-foreground max-w-sm mx-auto">
                Unable to query the isolated Supabase RPC endpoint. Please verify your connection or refresh the page.
              </p>
              <button
                type="button"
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
              <p className="text-xs text-muted-foreground">
                Try another search or category filter.
              </p>
            </div>
          ) : (
            <div className="space-y-8">
              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-5">
                {videos.map((video) => (
                  <Tanhua911Card
                    key={video.id}
                    video={video}
                    isSaved={savedIds.has(video.id)}
                    onToggleSave={toggleSave}
                  />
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
