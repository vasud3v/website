import {
  useState,
  useEffect,
  useMemo,
  useRef,
  useCallback,
  Fragment,
} from "react";
import { useSearch, useLocation } from "wouter";
import { keepPreviousData, useQueryClient } from "@tanstack/react-query";
import {
  useListRecordings,
  useListTags,
  listRecordings,
  getListRecordingsQueryKey,
  getListTagsQueryKey,
  ListRecordingsSort,
} from "@workspace/api-client-react";
import { Layout } from "@/components/Layout";
import { AdLeaderboard } from "@/components/ads/AdLeaderboard";
import { VideoCard } from "@/components/VideoCard";
import { AdGridCard } from "@/components/ads/AdGridCard";
import { isAdCard } from "@/lib/ad-creatives";
import { useRecentlyWatched } from "@/hooks/use-recently-watched";
import { usePreloadRecordings } from "@/hooks/use-preload-recordings";
import { useContinuousPrefetch } from "@/hooks/use-continuous-prefetch";
import { isConnectionConstrained } from "@/lib/connection";
import {
  MagnifyingGlass,
  X,
  CaretDown,
  SlidersHorizontal,
  Funnel,
  BookmarkSimple,
  Check,
  Plus,
  Trash,
  FilmStrip,
  Clock,
  WarningCircle,
  Tag,
  ArrowClockwise,
} from "@phosphor-icons/react";
import { AppPagination } from "@/components/ui/app-pagination";
import { getSavedPaginationProgress, savePaginationProgress } from "@/lib/pagination-progress";
import {
  getFilterPresets,
  saveFilterPreset,
  deleteFilterPreset,
  type FilterPreset,
} from "@/lib/filter-presets";
import { GENDER_OPTIONS, genderLabel } from "@/lib/genders";
import { useSearchSuggestions, useListPerformers } from "@/lib/api";
import { clearRecentSearches, readRecentSearches, rememberRecentSearch } from "@/lib/recent-searches";

const SORT_LABELS: Record<ListRecordingsSort, string> = {
  relevant: "Best match",
  newest: "Newest",
  popular: "Most viewed",
  oldest: "Oldest",
  largest: "Largest",
};

const ITEMS_PER_PAGE = isConnectionConstrained() ? 12 : 24;

function editDistance(a: string, b: string): number {
  const previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = previous[0];
    previous[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = previous[j];
      previous[j] = Math.min(previous[j] + 1, previous[j - 1] + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1));
      diagonal = above;
    }
  }
  return previous[b.length];
}

function parseTagList(raw: string): string[] {
  return raw
    ? raw
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean)
    : [];
}

function parsePage(raw: string | null): number {
  const n = parseInt(raw || "1", 10);
  return Number.isFinite(n) && n > 0 ? n : 1;
}

function parseSort(raw: string | null): ListRecordingsSort {
  const v = raw || "newest";
  return Object.prototype.hasOwnProperty.call(SORT_LABELS, v)
    ? (v as ListRecordingsSort)
    : "newest";
}

export default function Browse() {
  const searchString = useSearch();
  const [, setLocation] = useLocation();

  const [search, setSearch] = useState(
    () => new URLSearchParams(searchString).get("search") || "",
  );
  const [selectedTags, setSelectedTags] = useState<string[]>(() =>
    parseTagList(new URLSearchParams(searchString).get("tags") || ""),
  );
  const [gender, setGender] = useState(
    () => new URLSearchParams(searchString).get("gender") || "",
  );
  const [resolution, setResolution] = useState(
    () => new URLSearchParams(searchString).get("resolution") || "",
  );
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [sort, setSort] = useState<ListRecordingsSort>(() =>
    parseSort(new URLSearchParams(searchString).get("sort")),
  );
  const [showFilters, setShowFilters] = useState(false);
  const [tagSearch, setTagSearch] = useState("");
  const [pageLoading, setPageLoading] = useState(false);
  const [recentSearches, setRecentSearches] = useState<string[]>(() => readRecentSearches());
  const [showRecentSearches, setShowRecentSearches] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const { data: tagsData } = useListTags({
    query: { queryKey: getListTagsQueryKey(), staleTime: 60_000 },
  });


  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(search.trim()), 220);
    return () => window.clearTimeout(timer);
  }, [search]);

  const suggestionsEnabled = showRecentSearches && debouncedSearch.length >= 3;
  const { data: searchSuggestionsData, isLoading: suggestionsLoading } =
    useSearchSuggestions(debouncedSearch, { enabled: showRecentSearches && debouncedSearch.length >= 2 });
  const { data: popularPerformers } = useListPerformers(
    { limit: 100, sort: "count" },
    { enabled: suggestionsEnabled, staleTime: 5 * 60_000 },
  );
  const searchSuggestions = useMemo(() => {
    const exact = searchSuggestionsData?.suggestions ?? [];
    if (!suggestionsEnabled) return exact;
    const query = debouncedSearch.toLowerCase();
    const maxDistance = query.length >= 8 ? 2 : 1;
    const seen = new Set(exact.map((item) => `${item.type}:${item.label.toLowerCase()}`));
    const fuzzy = [
      ...(tagsData ?? []).map((tag) => ({
        type: "tag" as const, label: tag.tag, href: `/browse?tags=${encodeURIComponent(tag.tag)}`, subtitle: "Tag",
      })),
      ...(popularPerformers?.performers ?? []).map((performer) => ({
        type: "performer" as const, label: performer.username, href: `/performers/${encodeURIComponent(performer.username)}`, subtitle: "Performer",
      })),
    ].map((item) => ({ ...item, distance: editDistance(query, item.label.toLowerCase()) }))
      .filter((item) => item.distance > 0 && item.distance <= maxDistance && !seen.has(`${item.type}:${item.label.toLowerCase()}`))
      .sort((a, b) => a.distance - b.distance || a.label.localeCompare(b.label))
      .slice(0, 4)
      .map(({ distance: _distance, ...item }) => item);
    return [...exact, ...fuzzy].slice(0, 10);
  }, [searchSuggestionsData, suggestionsEnabled, debouncedSearch, tagsData, popularPerformers]);

  // ─── Filter presets ──────────────────────────────────
  const [presetMenuOpen, setPresetMenuOpen] = useState(false);
  const presetRef = useRef<HTMLDivElement>(null);
  const [savePresetOpen, setSavePresetOpen] = useState(false);
  const [presetName, setPresetName] = useState("");
  const [presets, setPresets] = useState<FilterPreset[]>(() =>
    getFilterPresets(),
  );
  const [savedPresetId, setSavedPresetId] = useState<string | null>(null);
  const saveInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!presetMenuOpen) return;
    const handler = (e: MouseEvent) => {
      if (presetRef.current && !presetRef.current.contains(e.target as Node)) {
        setPresetMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [presetMenuOpen]);

  useEffect(() => {
    const onShortcut = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const isTyping = target?.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target?.tagName || "");
      if (event.key === "/" && !isTyping && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault();
        searchInputRef.current?.focus();
      }
      if (event.key === "Escape" && document.activeElement === searchInputRef.current) {
        setShowRecentSearches(false);
        searchInputRef.current?.blur();
      }
    };
    window.addEventListener("keydown", onShortcut);
    return () => window.removeEventListener("keydown", onShortcut);
  }, []);

  const popularTags = useMemo(() => tagsData ?? [], [tagsData]);

  const filteredPopularTags = useMemo(() => {
    const unselected = popularTags.filter((t) => !selectedTags.includes(t.tag));
    if (!tagSearch.trim()) return unselected.slice(0, 50);
    return unselected
      .filter((t) => t.tag.toLowerCase().includes(tagSearch.toLowerCase()))
      .slice(0, 50);
  }, [popularTags, tagSearch, selectedTags]);

  const recordingsParams = useMemo(() => {
    const p = new URLSearchParams(searchString);
    let pageNum: number;
    if (p.has("page")) {
      pageNum = parsePage(p.get("page"));
    } else {
      const saved = getSavedPaginationProgress("browse");
      pageNum = saved > 1 ? saved : 1;
    }
    return {
      page: pageNum,
      limit: ITEMS_PER_PAGE,
      search: p.get("search") || undefined,
      tags: parseTagList(p.get("tags") || "").join(",") || undefined,
      gender: p.get("gender") || undefined,
      resolution: p.get("resolution") || undefined,
      sort: parseSort(p.get("sort")),
    };
  }, [searchString]);

  const { data, isLoading, isFetching, isError, refetch: retryRecordings } = useListRecordings(recordingsParams, {
    query: {
      queryKey: getListRecordingsQueryKey(recordingsParams),
      staleTime: 30_000,
      placeholderData: keepPreviousData,
    },
  });

  const recentlyWatched = useRecentlyWatched();
  const recordings = data?.data ?? [];

  // ─── Current-page media preload ───────────────────────────────────────
  usePreloadRecordings(recordings);

  const queryClient = useQueryClient();

  // ─── Continuous next-page prefetch (data + media) ────────────────────
  const fetchNextPrefetchPage = useCallback(
    async (page: number) => {
      const params = { ...recordingsParams, page };
      const res = await queryClient.ensureQueryData({
        queryKey: getListRecordingsQueryKey(params),
        queryFn: ({ signal }) => listRecordings(params, { signal }),
        staleTime: 5 * 60_000,
      });
      return (res?.data ?? []) as Array<{
        id: string | number;
        thumbnail_url?: string | null;
        sprite_url?: string | null;
        preview_url?: string | null;
      }>;
    },
    [recordingsParams, queryClient],
  );

  const prefetchResetKey = useMemo(() => {
    const { page: _page, ...filters } = recordingsParams;
    return JSON.stringify(filters);
  }, [recordingsParams]);

  const { sentinelRef: continuousSentinelRef } = useContinuousPrefetch({
    fetchPage: fetchNextPrefetchPage,
    currentPage: recordingsParams.page,
    prefetchAhead: 1,
    previewDepth: 1,
    eagerThumbs: Math.min(8, ITEMS_PER_PAGE),
    startSignal: data,
    resetKey: prefetchResetKey,
  });

  const handlePageChange = (newPage: number) => {
    setPageLoading(true);
    savePaginationProgress("browse", newPage);
    const params = new URLSearchParams(searchString);
    if (newPage > 1) params.set("page", String(newPage));
    else params.delete("page");
    const qs = params.toString();
    setLocation(`/browse${qs ? "?" + qs : ""}`);
    window.scrollTo({ top: 0, behavior: "auto" });
  };

  useEffect(() => {
    savePaginationProgress("browse", recordingsParams.page);
  }, [recordingsParams.page]);

  useEffect(() => {
    const p = new URLSearchParams(searchString);
    if (!p.has("page") && recordingsParams.page > 1) {
      p.set("page", String(recordingsParams.page));
      const qs = p.toString();
      setLocation(`/browse${qs ? "?" + qs : ""}`, { replace: true });
    }
  }, [searchString, recordingsParams.page, setLocation]);

  const totalPages = Math.max(1, Math.ceil((data?.total ?? 0) / ITEMS_PER_PAGE));
  useEffect(() => {
    const current = recordingsParams.page;
    if (!data || current <= totalPages) return;
    handlePageChange(totalPages);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, totalPages]);

  useEffect(() => {
    if (!isFetching && pageLoading) {
      const t = setTimeout(() => setPageLoading(false), 50);
      return () => clearTimeout(t);
    }
    return;
  }, [isFetching, pageLoading]);

  useEffect(() => {
    const p = new URLSearchParams(searchString);
    setSearch(p.get("search") || "");
    setSelectedTags(parseTagList(p.get("tags") || ""));
    setGender(p.get("gender") || "");
    setResolution(p.get("resolution") || "");
    setSort(parseSort(p.get("sort")));
  }, [searchString]);

  const pushFilters = useCallback(
    (overrides: {
      search?: string;
      tags?: string[];
      gender?: string;
      resolution?: string;
      sort?: string;
    }) => {
      const committedSearch = new URLSearchParams(searchString).get("search") || "";
      const nextSearch = overrides.search ?? committedSearch;
      const nextTags = overrides.tags ?? selectedTags;
      // Typing a query or picking tags implies "best match"; an explicit sort
      // choice (e.g. "Newest") is never overridden.
      const wantsRelevance =
        overrides.sort === undefined &&
        sort === "newest" &&
        (nextSearch.trim().length > 0 || nextTags.length > 0);
      const next = {
        search: committedSearch,
        tags: selectedTags,
        gender,
        resolution,
        sort: (wantsRelevance ? "relevant" : sort) as string,
        ...overrides,
      };
      setSearch(next.search);
      setSelectedTags(next.tags);
      setGender(next.gender);
      setResolution(next.resolution);
      setSort((next.sort as ListRecordingsSort) || "newest");
      savePaginationProgress("browse", 1);
      const params = new URLSearchParams();
      if (next.search) params.set("search", next.search);
      if (next.tags.length) params.set("tags", next.tags.join(","));
      if (next.gender) params.set("gender", next.gender);
      if (next.resolution) params.set("resolution", next.resolution);
      if (next.sort && next.sort !== "newest") params.set("sort", next.sort);
      setLocation(`/browse${params.toString() ? "?" + params.toString() : ""}`);
    },
    [selectedTags, gender, resolution, sort, searchString, setLocation],
  );

  const handleSearch = (e: React.FormEvent) => {
    e.preventDefault();
    const term = search.trim().replace(/\s+/g, " ");
    setSearch(term);
    if (term) setRecentSearches(rememberRecentSearch(term));
    setShowRecentSearches(false);
    pushFilters({ search: term });
  };

  const applyRecentSearch = (term: string) => {
    setSearch(term);
    setRecentSearches(rememberRecentSearch(term));
    setShowRecentSearches(false);
    pushFilters({ search: term });
  };

  const clearSearch = () => {
    setSearch("");
    setShowRecentSearches(false);
    pushFilters({ search: "" });
    searchInputRef.current?.focus();
  };

  const clearRecentSearchHistory = () => {
    clearRecentSearches();
    setRecentSearches([]);
    setShowRecentSearches(false);
    searchInputRef.current?.focus();
  };

  const toggleTag = (tag: string) => {
    const next = selectedTags.includes(tag)
      ? selectedTags.filter((t) => t !== tag)
      : [...selectedTags, tag];
    pushFilters({ tags: next });
  };

  const toggleGender = (val: string) =>
    pushFilters({ gender: gender === val ? "" : val });

  const selectResolution = (value: string) => pushFilters({ resolution: value });

  const clearAll = () => setLocation("/browse");

  const hasFilters = !!(
    search ||
    selectedTags.length ||
    gender ||
    resolution ||
    sort !== "newest"
  );
  const activeFilterCount =
    (selectedTags.length > 0 ? 1 : 0) + (gender ? 1 : 0) + (resolution ? 1 : 0);

  // ─── Filter presets handlers ────────────────────────────
  const refreshPresets = () => setPresets(getFilterPresets());

  const handleSavePreset = () => {
    if (!presetName.trim()) return;
    const saved = saveFilterPreset({
      name: presetName.trim(),
      search,
      tags: selectedTags,
      gender,
      resolution,
      sort: sort as string,
    });
    setSavedPresetId(saved.id);
    setSavePresetOpen(false);
    setPresetName("");
    refreshPresets();
    setTimeout(() => setSavedPresetId(null), 2000);
  };

  const handleLoadPreset = (preset: FilterPreset) => {
    const params = new URLSearchParams();
    if (preset.search) params.set("search", preset.search);
    if (preset.tags.length) params.set("tags", preset.tags.join(","));
    if (preset.gender) params.set("gender", preset.gender);
    if (preset.resolution) params.set("resolution", preset.resolution);
    if (preset.sort && preset.sort !== "newest")
      params.set("sort", preset.sort);
    setPresetMenuOpen(false);
    setLocation(`/browse${params.toString() ? "?" + params.toString() : ""}`);
  };

  const handleDeletePreset = (id: string) => {
    deleteFilterPreset(id);
    refreshPresets();
  };

  return (
    <Layout>
      <section className="px-4 sm:px-6 py-10">
        <div className="container mx-auto">
          {/* ── Top bar ─────────────────────────────────────── */}
          <div className="flex flex-col gap-3 mb-6">
            <div className="flex flex-col sm:flex-row sm:items-center gap-3">
              <div>
                <div className="flex items-center gap-2.5">
                  <div className="w-7 h-7 rounded-lg bg-primary/10 flex items-center justify-center">
                    <FilmStrip size={15} weight="duotone" className="text-primary" />
                  </div>
                  <h1 className="text-xl font-bold tracking-tight">Browse recordings</h1>
                </div>
                <p className="text-xs text-muted-foreground mt-1.5 max-w-xl">
                  Search public adult cam recording listings by title or performer, narrow results with tags and filters, and sort the catalogue to find relevant entries. 18+ only.
                </p>
                {data && data.total != null && (
                  <p className="text-xs text-muted-foreground/75 mt-1 tabular-nums font-mono">
                    {(data.totalIsEstimate ?? false) ? "≈ " : ""}{data.total.toLocaleString()} recordings
                  </p>
                )}
              </div>

              <div className="sm:ml-auto flex flex-wrap items-center gap-2">
                {/* Search */}
                <form onSubmit={handleSearch} className="relative">
                  <MagnifyingGlass size={14} weight="regular" className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground/60 pointer-events-none" />
                  <input
                    ref={searchInputRef}
                    type="search"
                    placeholder="Search recordings…"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    onFocus={() => setShowRecentSearches(true)}
                    onBlur={() => window.setTimeout(() => setShowRecentSearches(false), 180)}
                    className="h-9 w-full sm:w-64 [&::-webkit-search-cancel-button]:hidden bg-secondary border border-border/60 hover:border-border focus:border-primary/60 rounded-lg pl-8 pr-16 text-xs outline-none transition-all duration-200 placeholder:text-muted-foreground/40 focus:ring-2 focus:ring-primary/5"
                    aria-label="Search recordings"
                    aria-keyshortcuts="/"
                    aria-expanded={
                      showRecentSearches &&
                      (search.trim().length >= 2 || (!search.trim() && recentSearches.length > 0))
                    }
                    aria-controls={
                      search.trim().length >= 2
                        ? "search-suggestions"
                        : !search.trim()
                          ? "recent-searches"
                          : undefined
                    }
                  />
                  <span className="absolute right-2 top-1/2 -translate-y-1/2 flex items-center gap-1">
                    {search ? (
                      <button type="button" onClick={clearSearch} className="w-6 h-6 inline-flex items-center justify-center rounded text-muted-foreground hover:text-foreground hover:bg-background/70" aria-label="Clear search">
                        <X size={13} weight="bold" />
                      </button>
                    ) : (
                      <kbd className="hidden sm:inline-flex h-5 items-center rounded border border-border/70 px-1.5 text-[9px] text-muted-foreground/60">/</kbd>
                    )}
                    <button type="submit" className="w-6 h-6 inline-flex items-center justify-center rounded text-primary hover:bg-primary/10" aria-label="Submit search">
                      <MagnifyingGlass size={13} weight="bold" />
                    </button>
                  </span>
                  {showRecentSearches && search.trim().length >= 2 && (
                    <div id="search-suggestions" role="listbox" aria-label="Search suggestions" className="absolute left-0 right-0 top-full mt-1 z-50 rounded-lg border border-border/60 bg-card p-1.5 shadow-xl">
                      {suggestionsLoading && searchSuggestions.length === 0 ? (
                        <p className="px-2 py-2 text-xs text-muted-foreground">Searching…</p>
                      ) : searchSuggestions.length > 0 ? (
                        searchSuggestions.slice(0, 7).map((item) => (
                          <button key={`${item.type}-${item.href}`} type="button" role="option" aria-selected="false"
                            onMouseDown={(event) => event.preventDefault()}
                            onClick={() => { setShowRecentSearches(false); setLocation(item.href); }}
                            className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-xs text-muted-foreground hover:bg-secondary hover:text-foreground">
                            <span className="min-w-0 flex-1 truncate">{item.label}</span>
                            <span className="text-[9px] uppercase tracking-wide text-muted-foreground/50">{item.subtitle === "Tag" || item.subtitle === "Performer" ? "Suggested" : item.type}</span>
                          </button>
                        ))
                      ) : (
                        <p className="px-2 py-2 text-xs text-muted-foreground">No quick matches. Press Enter to search all recordings.</p>
                      )}
                    </div>
                  )}
                  {showRecentSearches && !search.trim() && recentSearches.length > 0 && (
                    <div id="recent-searches" role="group" aria-label="Recent searches" className="absolute left-0 right-0 top-full mt-1 z-50 rounded-lg border border-border/60 bg-card p-1.5 shadow-xl">
                      <div className="flex items-center justify-between gap-2 px-2 py-1">
                        <span className="text-[9px] font-semibold uppercase tracking-wider text-muted-foreground/60">Recent searches</span>
                        <button
                          type="button"
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={clearRecentSearchHistory}
                          className="rounded px-1.5 py-1 text-[10px] font-medium text-muted-foreground hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60"
                          aria-label="Clear recent searches"
                          title="Clear recent searches"
                        >
                          Clear
                        </button>
                      </div>
                      {recentSearches.map((term) => (
                        <button
                          key={term}
                          type="button"
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => applyRecentSearch(term)}
                          className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-xs text-muted-foreground hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60"
                        >
                          <Clock size={12} weight="regular" className="shrink-0 opacity-60" />
                          <span className="min-w-0 flex-1 truncate">{term}</span>
                          <span className="text-[9px] text-muted-foreground/40">Search</span>
                        </button>
                      ))}
                    </div>
                  )}
                </form>

                {/* Sort */}
                <div className="relative">
                  <select
                    value={sort}
                    onChange={(e) => pushFilters({ sort: e.target.value })}
                    className="h-8 appearance-none bg-secondary border border-border/60 hover:border-border rounded pl-3 pr-7 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-primary/60 focus-visible:ring-offset-2 focus-visible:ring-offset-background transition-colors cursor-pointer"
                    aria-label="Sort recordings"
                  >
                    {Object.entries(SORT_LABELS).map(([val, label]) => (
                      <option key={val} value={val}>
                        {label}
                      </option>
                    ))}
                  </select>
                  <CaretDown size={11} weight="bold" className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground pointer-events-none" />
                </div>

                {/* Filter presets — save / load */}
                <div ref={presetRef} className="relative">
                  <button
                    onClick={() => {
                      setPresetMenuOpen((p) => !p);
                      setSavePresetOpen(false);
                    }}
                    className={`h-8 flex items-center gap-1.5 px-3 text-xs border rounded transition-all ${
                      presetMenuOpen
                        ? "border-primary/60 text-primary"
                        : "border-border/60 text-muted-foreground hover:text-foreground hover:border-border"
                    }`}
                    aria-label="Filter presets"
                  >
                    <BookmarkSimple size={13} weight="regular" />
                    Presets
                  </button>

                  {presetMenuOpen && (
                    <div className="absolute right-0 top-full mt-1 z-50 w-64 glass-dropdown rounded overflow-hidden">
                      <div className="p-2 border-b border-border/40">
                        <div className="flex gap-1">
                          <input
                            ref={saveInputRef}
                            type="text"
                            aria-label="Preset name"
                            placeholder="Save current as…"
                            value={presetName}
                            onChange={(e) => setPresetName(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") handleSavePreset();
                            }}
                            maxLength={40}
                            className="flex-1 h-7 bg-card border border-border/40 focus:border-primary/50 rounded-md px-2 text-xs outline-none"
                          />
                          <button
                            onClick={handleSavePreset}
                            disabled={!presetName.trim()}
                            className="w-7 h-7 flex items-center justify-center border border-primary/30 text-primary rounded-md disabled:opacity-40 hover:border-primary/60 transition-opacity"
                            title="Save preset"
                          >
                            <Plus size={13} weight="bold" />
                          </button>
                        </div>
                      </div>
                      {presets.length === 0 ? (
                        <div className="px-3 py-4 text-center">
                          <p className="text-[11px] text-muted-foreground">
                            No saved presets.
                          </p>
                          <p className="text-[11px] text-muted-foreground/60">
                            Save filter combos above.
                          </p>
                        </div>
                      ) : (
                        <div className="max-h-48 overflow-y-auto">
                          {presets.map((preset) => (
                            <div
                              key={preset.id}
                              className="flex items-center gap-1 px-2 py-1.5 text-xs hover:bg-secondary transition-colors group"
                            >
                              <button
                                onClick={() => handleLoadPreset(preset)}
                                className="flex-1 flex items-center gap-2 min-w-0 text-left"
                              >
                                {savedPresetId === preset.id ? (
                                  <Check size={12} weight="bold" className="text-green-500 shrink-0" />
                                ) : (
                                  <BookmarkSimple size={13} weight="regular" className="text-muted-foreground/40 shrink-0" />
                                )}
                                <span className="truncate">{preset.name}</span>
                                {(preset.tags.length > 0 || preset.gender) && (
                                  <span className="text-[9px] text-muted-foreground/40 shrink-0 ml-auto">
                                    {[
                                      preset.gender,
                                      ...preset.tags.slice(0, 2),
                                    ]
                                      .filter(Boolean)
                                      .join(", ")}
                                  </span>
                                )}
                              </button>
                              <button
                                onClick={() => handleDeletePreset(preset.id)}
                                className="w-5 h-5 flex items-center justify-center text-muted-foreground/30 hover:text-destructive opacity-0 group-hover:opacity-100 transition-all shrink-0"
                                title="Delete preset"
                              >
                                <Trash size={12} weight="regular" />
                              </button>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {/* Filter toggle */}
                <button
                  onClick={() => {
                    setShowFilters((f) => !f);
                    setPresetMenuOpen(false);
                  }}
                  className={`h-8 flex items-center gap-1.5 px-3 text-xs border rounded transition-all ${
                    showFilters || activeFilterCount > 0
                      ? "border-primary/60 text-primary"
                      : "border-border/60 text-muted-foreground hover:text-foreground hover:border-border"
                  }`}
                  aria-label="Toggle filters"
                >
                  <SlidersHorizontal size={13} weight="bold" />
                  Filters
                  {activeFilterCount > 0 && (
                    <span className="ml-0.5 min-w-[16px] h-4 rounded-full border border-primary/40 text-primary text-[9px] font-bold flex items-center justify-center px-1">
                      {activeFilterCount}
                    </span>
                  )}
                </button>

                {hasFilters && (
                  <button
                    onClick={clearAll}
                    className="h-8 flex items-center gap-1.5 px-3 text-xs text-muted-foreground hover:text-foreground border border-border/60 hover:border-border rounded transition-colors"
                  >
                    <X size={12} weight="bold" /> Clear all
                  </button>
                )}
                <p className="text-[10px] text-muted-foreground/40 sm:ml-1">Press <kbd className="rounded border border-border/60 px-1 py-0.5">/</kbd> to search</p>
              </div>
            </div>

            {/* ── Expanded filter panel ─────────────────────── */}
            {showFilters && (
              <div className="border border-border/50 rounded-xl bg-secondary p-4 sm:p-5 space-y-5 animate-fade-in-up">
                {/* Resolution filter */}
                <div className="max-w-xs">
                  <label htmlFor="browse-resolution" className="block text-[10px] uppercase tracking-widest text-muted-foreground font-semibold mb-2.5">Resolution</label>
                  <select id="browse-resolution" value={resolution} onChange={(event) => selectResolution(event.target.value)}
                    className="h-8 w-full bg-background border border-border/60 rounded-lg px-3 text-xs text-foreground outline-none focus:border-primary/50">
                    <option value="">All resolutions</option>
                    <option value="4K">4K</option>
                    <option value="1080p">1080p</option>
                    <option value="720p">720p</option>
                    <option value="480p">480p</option>
                    <option value="360p">360p</option>
                  </select>
                </div>
                {/* Gender chips */}
                <div>
                  <p className="text-[10px] uppercase tracking-widest text-muted-foreground font-semibold mb-2.5">
                    Gender
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {GENDER_OPTIONS.map(({ value, label }) => (
                      <button
                        key={value}
                        onClick={() => toggleGender(value)}
                        className={`h-7 px-3 text-[11px] font-medium rounded-lg border transition-all duration-150 ${
                          gender === value
                            ? "border-primary/60 text-primary"
                            : "border-border/60 text-muted-foreground hover:border-border hover:text-foreground hover:bg-background/50"
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Tags multi-select */}
                <div>
                  <div className="flex items-center justify-between mb-2.5">
                    <p className="text-[10px] uppercase tracking-widest text-muted-foreground font-semibold flex items-center gap-1.5">
                      <Tag size={12} weight="duotone" />
                      Tags
                      {selectedTags.length > 0 && (
                        <span className="ml-1.5 text-primary font-bold normal-case tracking-normal text-[11px]">
                          {selectedTags.length} selected
                        </span>
                      )}
                    </p>
                    {selectedTags.length > 0 && (
                      <button
                        onClick={() => pushFilters({ tags: [] })}
                        className="text-[10px] text-muted-foreground hover:text-foreground transition-colors"
                      >
                        Clear tags
                      </button>
                    )}
                  </div>

                  {/* Selected tag chips */}
                  {selectedTags.length > 0 && (
                    <div className="flex flex-wrap gap-1.5 mb-3">
                      {selectedTags.map((tag) => (
                        <button
                          key={tag}
                          onClick={() => toggleTag(tag)}
                          className="inline-flex items-center gap-1.5 h-7 px-2.5 text-[11px] font-medium border border-primary/60 text-primary rounded-lg hover:border-primary/80 transition-all duration-150"
                        >
                          {tag}
                          <X size={10} weight="bold" />
                        </button>
                      ))}
                    </div>
                  )}

                  {/* Tag search input */}
                  <div className="relative mb-2.5">
                    <MagnifyingGlass size={12} weight="regular" className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground/50" />
                    <input
                      type="text"
                      aria-label="Search tags"
                      placeholder="Search tags…"
                      value={tagSearch}
                      onChange={(e) => setTagSearch(e.target.value)}
                      className="w-full h-8 bg-background border border-border/60 focus:border-primary/50 rounded-lg pl-7 pr-3 text-xs outline-none transition-all duration-200 placeholder:text-muted-foreground/40"
                    />
                  </div>

                  {/* Unselected tag grid */}
                  <div className="flex flex-wrap gap-1.5 max-h-48 overflow-y-auto pr-1">
                    {filteredPopularTags.map(({ tag, count }) => (
                      <button
                        key={tag}
                        onClick={() => toggleTag(tag)}
                        className="inline-flex items-center gap-1.5 h-7 px-2.5 text-[11px] border border-border/50 text-muted-foreground hover:border-primary/50 hover:text-primary hover:bg-primary/5 rounded-lg transition-all duration-150 dark:bg-card"
                      >
                        {tag}
                        <span className="text-[9px] text-muted-foreground/50 font-medium">
                          {count}
                        </span>
                      </button>
                    ))}
                    {filteredPopularTags.length === 0 && tagSearch && (
                      <p className="text-[11px] text-muted-foreground/50 py-2 italic">
                        No tags match "{tagSearch}"
                      </p>
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* Active filter pills */}
            {(selectedTags.length > 0 || gender || resolution) && (
              <div className="flex flex-wrap items-center gap-1.5 animate-fade-in-up">
                <span className="text-[10px] text-muted-foreground/50 uppercase tracking-wide shrink-0">
                  Filtering by:
                </span>
                {resolution && (
                  <span className="inline-flex items-center gap-1 h-7 px-2.5 text-[11px] font-medium text-primary border border-primary/30 rounded-lg">
                    {resolution}
                    <button onClick={() => selectResolution("")} className="hover:text-primary/80 transition-colors" aria-label="Remove resolution filter"><X size={10} weight="bold" /></button>
                  </span>
                )}
                {gender && (
                  <span className="inline-flex items-center gap-1 h-7 px-2.5 text-[11px] font-medium text-primary border border-primary/30 rounded-lg">
                    {genderLabel(gender)}
                    <button
                      onClick={() => toggleGender(gender)}
                      className="hover:text-primary/80 transition-colors"
                      aria-label="Remove gender filter"
                    >
                      <X size={10} weight="bold" />
                    </button>
                  </span>
                )}
                {selectedTags.map((tag) => (
                  <span
                    key={tag}
                    className="inline-flex items-center gap-1 h-7 px-2.5 text-[11px] font-medium text-primary border border-primary/30 rounded-lg"
                  >
                    #{tag}
                    <button
                      onClick={() => toggleTag(tag)}
                      className="hover:text-primary/80 transition-colors"
                      aria-label={`Remove ${tag} tag filter`}
                    >
                      <X size={10} weight="bold" />
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>

          {/* ── Grid ──────────────────────────────────────────── */}
        </div>
      </section>

      <section className="px-4 sm:px-6 py-10 pt-2">
        <div className="container mx-auto">
          {/* Top-of-grid ad — 728×90 / 468×60 / 300×100 */}
          <AdLeaderboard className="mb-8" />

          {isLoading && recordingsParams.page === 1 ? (
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-x-4 gap-y-8">
              {Array.from({ length: ITEMS_PER_PAGE }).map((_, i) => (
                <div key={i} className="space-y-2.5 animate-pulse">
                  <div className="w-full aspect-video rounded-lg bg-secondary/60" />
                  <div className="h-3 w-3/4 rounded bg-secondary/40" />
                  <div className="h-3 w-1/2 rounded bg-secondary/30" />
                </div>
              ))}
            </div>
          ) : isError ? (
            <div className="py-24 sm:py-32 text-center border border-border/30 rounded-2xl bg-secondary/10">
              <div className="w-14 h-14 rounded-full bg-destructive/10 flex items-center justify-center mx-auto mb-4">
                <WarningCircle size={28} weight="duotone" className="text-destructive/70" />
              </div>
              <p className="text-sm text-foreground mb-1">Couldn&apos;t load recordings.</p>
              <p className="text-xs text-muted-foreground/50 mb-5 max-w-xs mx-auto">
                There may be a temporary connection issue. Your search and filters are unchanged.
              </p>
              <button
                type="button"
                onClick={() => void retryRecordings()}
                className="inline-flex items-center gap-1.5 h-9 px-4 text-xs font-semibold text-primary border border-primary/30 hover:border-primary/60 rounded-lg transition-colors"
              >
                <ArrowClockwise size={14} weight="bold" />
                Try again
              </button>
            </div>
          ) : recordings.length > 0 ? (
            <>
              <div className="relative">
                <div
                  className={`grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-x-4 gap-y-8 animate-fade-in-up ${pageLoading ? "opacity-30 saturate-50" : "transition-all duration-300"}`}
                >
                  {recordings.map((rec, i) => (
                    <Fragment key={rec.id}>
                      <VideoCard
                        recording={rec}
                        fetchPriority={i < 4 ? "high" : undefined}
                        isWatched={recentlyWatched.has(rec.id)}
                        showAdd
                      />
                      {isAdCard(recordings, i) && <AdGridCard />}
                    </Fragment>
                  ))}
                </div>

                {pageLoading && (
                  <div className="absolute inset-0 flex items-center justify-center z-10 bg-background/80 backdrop-blur-sm transition-all duration-300">
                    <div className="flex flex-col items-center gap-3">
                      <span className="w-8 h-8 border-2 border-primary/30 border-t-primary rounded-full animate-spin" />
                      <span className="text-xs text-muted-foreground animate-pulse">
                        Loading page…
                      </span>
                    </div>
                  </div>
                )}
              </div>

              {/* Scroll sentinel — continuous prefetch hook warms next page data + media */}
              <div
                ref={continuousSentinelRef}
                aria-hidden
                className="h-px w-full"
              />
            </>
          ) : (
            <div className="py-24 sm:py-32 text-center border border-border/30 rounded-2xl bg-secondary/10">
              <div className="w-14 h-14 rounded-full bg-secondary/50 flex items-center justify-center mx-auto mb-4">
                <Funnel size={28} weight="duotone" className="text-muted-foreground/30" />
              </div>
              <p className="text-sm text-muted-foreground mb-1">
                No recordings match your filters.
              </p>
              <p className="text-xs text-muted-foreground/40 mb-5 max-w-xs mx-auto">
                Try different search terms or clear filters to see more results.
              </p>
              <button
                onClick={clearAll}
                className="inline-flex items-center gap-1.5 h-8 px-4 text-xs font-medium text-primary hover:text-primary/80 border border-primary/20 hover:border-primary/40 rounded-lg transition-colors"
              >
                <X size={12} weight="bold" />
                Clear all filters
              </button>
            </div>
          )}

          {/* Pre-pagination ad — responsive rectangle: 728×90 / 468×60 / 300×100 */}
          <AdLeaderboard mobile="rect-300x100" className="mt-12" />

          {/* ── Pagination (renders even on empty pages so users can navigate back) ── */}
          {data && data.total > 0 && (
            <div className="mt-12 flex flex-col items-center gap-4">
              <div className="text-xs text-muted-foreground/60 flex items-center gap-2">
                <span className="tabular-nums">Page {recordingsParams.page}</span>
                <span className="w-px h-3 bg-border/40" />
                <span className="tabular-nums">
                  {Math.ceil(data.total / recordingsParams.limit)} total
                </span>
                <span className="w-px h-3 bg-border/40" />
                <span className="tabular-nums">
                  {data.total.toLocaleString()}
                </span>{" "}
                recordings
              </div>
              <div className="w-full max-w-4xl flex justify-center">
                <AppPagination
                  itemsCount={data.total}
                  itemsPerPage={ITEMS_PER_PAGE}
                  currentPage={recordingsParams.page}
                  onPageChange={handlePageChange}
                  pageRangeDisplayed={5}
                  marginPagesDisplayed={2}
                />
              </div>
            </div>
          )}
        </div>
      </section>
    </Layout>
  );
}

// asset-cache-bust: 2026-11-25T2 (poisoned /assets/* immutable entries)

if (typeof window !== "undefined") { (window as unknown as { __chunkBuilds?: Record<string, number> }).__chunkBuilds = { b2: 1 }; }
