import { useMemo, useState } from "react";
import { useListTags, getListTagsQueryKey } from "@workspace/api-client-react";
import { Layout } from "@/components/Layout";
import { Link } from "wouter";
import { Skeleton } from "@/components/ui/skeleton";
import { AdBanner } from "@/components/ads/AdBanner";
import { AdLeaderboard } from "@/components/ads/AdLeaderboard";
import { Tag, Hash, ArrowClockwise, MagnifyingGlass, X } from "@phosphor-icons/react";
import { filterTagsByQuery, sortTagsByCount } from "@/lib/tag-search";

export default function TagsPage() {
  const {
    data: tags,
    isLoading,
    isError,
    refetch,
    isFetching,
  } = useListTags({ query: { queryKey: getListTagsQueryKey(), staleTime: 30_000 } });
  const [tagSearch, setTagSearch] = useState("");

  const sorted = useMemo(() => sortTagsByCount(tags ?? []), [tags]);
  const filtered = useMemo(
    () => filterTagsByQuery(sorted, tagSearch),
    [sorted, tagSearch],
  );
  const maxCount = Math.max(1, sorted[0]?.count ?? 0);
  const hasSearch = tagSearch.trim().length > 0;

  return (
    <Layout>
      <div className="container mx-auto px-4 sm:px-6 py-10 max-w-4xl">
        <div className="mb-10">
          <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground mb-2">
            <Tag size={15} weight="duotone" className="text-primary" />
            <span>Tags</span>
          </div>
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-foreground">Browse recordings by tag</h1>
          <p className="text-sm text-muted-foreground mt-2 max-w-2xl">Use topic tags to explore the public recording catalogue. Select a tag to open matching listings, then refine your results with the browse filters. Adults 18+ only.</p>
          {sorted.length > 0 && (
            <p className="text-sm text-muted-foreground mt-2">
              {sorted.length.toLocaleString()} categories across the archive
            </p>
          )}
        </div>

        {/* Top ad — 728×90 / 468×60 / 300×250 on phones */}
        <AdLeaderboard mobile="medium-rect-300x250" className="mb-10" />

        {!isLoading && !(isError && !tags) && sorted.length > 0 && (
          <div className="mb-6 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div role="search" className="relative w-full sm:max-w-sm">
              <MagnifyingGlass size={15} weight="regular" className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground/50 pointer-events-none" />
              <input
                type="search"
                value={tagSearch}
                onChange={(event) => setTagSearch(event.target.value)}
                placeholder="Find a tag…"
                aria-label="Search tags"
                aria-controls="tag-results"
                autoComplete="off"
                className="h-10 w-full appearance-none [&::-webkit-search-cancel-button]:hidden bg-secondary border border-border/60 hover:border-border focus:border-primary/60 rounded-lg pl-9 pr-10 text-sm outline-none transition-colors placeholder:text-muted-foreground/50 focus:ring-2 focus:ring-primary/10"
              />
              {tagSearch && (
                <button
                  type="button"
                  onClick={() => setTagSearch("")}
                  className="absolute right-2 top-1/2 -translate-y-1/2 w-7 h-7 inline-flex items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-background/70 transition-colors"
                  aria-label="Clear tag search"
                >
                  <X size={13} weight="bold" />
                </button>
              )}
            </div>
            <p className="text-xs text-muted-foreground/70 tabular-nums" role="status">
              {hasSearch
                ? `${filtered.length.toLocaleString()} of ${sorted.length.toLocaleString()} tags match`
                : `${sorted.length.toLocaleString()} tags`}
            </p>
          </div>
        )}

        <div id="tag-results">
        {isLoading ? (
          <div className="flex flex-wrap gap-2">
            {[...Array(40)].map((_, i) => (
              <Skeleton key={i} className="h-8 rounded-lg" style={{ width: `${60 + ((i * 37) % 100)}px` }} />
            ))}
          </div>
        ) : isError && !tags ? (
          <div className="py-20 text-center border border-border/30 rounded-2xl bg-secondary/10" role="alert">
            <div className="w-14 h-14 rounded-full bg-secondary/50 flex items-center justify-center mx-auto mb-4">
              <Tag size={28} weight="duotone" className="text-muted-foreground/40" />
            </div>
            <p className="text-sm font-medium text-foreground mb-1">Tags couldn’t be loaded.</p>
            <p className="text-xs text-muted-foreground mb-5">The archive may be temporarily unavailable. Your data hasn’t been changed.</p>
            <button
              type="button"
              onClick={() => void refetch()}
              disabled={isFetching}
              className="inline-flex items-center gap-2 h-9 px-4 text-xs font-medium text-primary border border-primary/30 hover:border-primary/60 rounded-lg transition-colors disabled:opacity-50"
            >
              <ArrowClockwise size={13} weight="bold" className={isFetching ? "animate-spin" : ""} />
              Try again
            </button>
          </div>
        ) : filtered.length > 0 ? (
          <div className="flex flex-wrap gap-2 items-baseline" aria-label="Tag results">
            {filtered.map(({ tag, count }, index) => {
              const weight = count / maxCount;
              const size = weight > 0.7 ? "text-base font-bold" : weight > 0.4 ? "text-sm font-semibold" : "text-xs font-medium";
              const opacity = weight > 0.5 ? "text-foreground" : weight > 0.2 ? "text-foreground/70" : "text-muted-foreground";
              const padding = weight > 0.7 ? "px-3 py-1.5" : weight > 0.4 ? "px-2.5 py-1" : "px-2 py-0.5";

              return (
                <Link
                  key={tag}
                  href={`/browse?tags=${encodeURIComponent(tag)}`}
                  className={`inline-flex items-baseline gap-1.5 ${padding} border border-border/40 hover:border-primary/40 hover:bg-primary/5 hover:text-primary rounded-lg transition-all duration-200 animate-fade-in-up ${size} ${opacity}`}
                  style={{ animationDelay: `${(index % 40) * 15}ms` }}
                >
                  <Hash size={11} weight="bold" className={`opacity-40 self-center ${weight > 0.5 ? "inline" : "hidden sm:inline"}`} />
                  {tag}
                  <span className="text-[10px] text-muted-foreground/50 font-normal tabular-nums">{count.toLocaleString()}</span>
                </Link>
              );
            })}
          </div>
        ) : hasSearch ? (
          <div className="py-20 text-center border border-border/30 rounded-2xl bg-secondary/10" role="status">
            <div className="w-14 h-14 rounded-full bg-secondary/50 flex items-center justify-center mx-auto mb-4">
              <MagnifyingGlass size={28} weight="duotone" className="text-muted-foreground/40" />
            </div>
            <p className="text-sm font-medium text-foreground mb-1">No tags match “{tagSearch.trim()}”.</p>
            <p className="text-xs text-muted-foreground mb-5">Try a shorter term or check the spelling.</p>
            <button
              type="button"
              onClick={() => setTagSearch("")}
              className="inline-flex items-center gap-2 h-9 px-4 text-xs font-medium text-primary border border-primary/30 hover:border-primary/60 rounded-lg transition-colors"
            >
              <X size={13} weight="bold" />
              Clear search
            </button>
          </div>
        ) : (
          <div className="py-24 text-center border border-border/30 rounded-2xl bg-secondary/10 animate-fade-in-up">
            <div className="w-14 h-14 rounded-full bg-secondary/50 flex items-center justify-center mx-auto mb-4">
              <Tag size={28} weight="duotone" className="text-muted-foreground/30" />
            </div>
            <p className="text-sm text-muted-foreground">No tags found.</p>
          </div>
        )}
        </div>
        {/* Bottom ad — 300×100 rectangle */}
        <div className="mt-10 flex justify-center">
          <AdBanner file="rect-300x100" />
        </div>
      </div>
    </Layout>
  );
}

// asset-cache-bust: 2026-11-25T2 (poisoned /assets/* immutable entries)

if (typeof window !== "undefined") { (window as unknown as { __chunkBuilds?: Record<string, number> }).__chunkBuilds = { b2: 1 }; }
