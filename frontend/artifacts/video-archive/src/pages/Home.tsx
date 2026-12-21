import {
  useGetStats,
  useListRecordings,
  useListTags,
  getGetStatsQueryKey,
  getListRecordingsQueryKey,
  getListTagsQueryKey,
} from "@workspace/api-client-react";
import { useListPerformers, useListRecommendations } from "@/lib/api";
import { Link, useLocation } from "wouter";
import { Layout } from "@/components/Layout";
import { VideoCard } from "@/components/VideoCard";
import { AdGridCard } from "@/components/ads/AdGridCard";
import { isAdCard } from "@/lib/ad-creatives";
import { PerformerCard } from "@/components/PerformerCard";
import { Fragment, useState } from "react";
import { useQuery, keepPreviousData } from "@tanstack/react-query";
import { useAuth } from "@/contexts/AuthContext";
import { userApi, parseCloudItem, cloudItemToRecording } from "@/lib/user-api";
import { Skeleton } from "@/components/ui/skeleton";
import { useRecentlyWatched } from "@/hooks/use-recently-watched";
import { usePreloadRecordings } from "@/hooks/use-preload-recordings";
import { useConnectionConstrained } from "@/hooks/use-connection-quality";
import { buildThumbnailFallbacks } from "@/lib/mirrors";
import { excludeAlreadyShown } from "@/lib/discovery";
import { AdLeaderboard } from "@/components/ads/AdLeaderboard";
import { Search, ArrowRight, TrendingUp, Clock, Users, Tags, Clapperboard, Star, AlertCircle, RefreshCw } from "lucide-react";

type Tab = "recent" | "popular";

function VideoSkeleton() {
  return (
    <div className="space-y-2.5">
      <Skeleton className="w-full aspect-video rounded-sm" />
      <Skeleton className="h-3 w-3/4" />
      <Skeleton className="h-3 w-1/2" />
    </div>
  );
}

function hasThumbnail(recording: {
  thumbnail_url?: string | null;
  thumbnail_mirrors?: Record<string, string> | null;
}): boolean {
  return buildThumbnailFallbacks(recording).length > 0;
}

export default function Home() {
  const [_, setLocation] = useLocation();
  const [search, setSearch] = useState("");
  const [tab, setTab] = useState<Tab>("recent");
  const { user } = useAuth();

  // Slow links get a lighter grid: 12 items instead of 24. Re-evaluates live
  // (Network API change / measured thumbnail speed / Data Saver toggle).
  const isConstrained = useConnectionConstrained();
  const pageSize = isConstrained ? 12 : 24;

  const { data: stats } = useGetStats({ query: { queryKey: getGetStatsQueryKey(), staleTime: 30_000 } });

  const { data: continueWatching = [] } = useQuery({
    queryKey: ["user", "continue-watching"],
    queryFn: () => userApi.getContinueWatching(8),
    enabled: !!user,
    staleTime: 60_000,
  });
  const recentParams = { limit: pageSize * 2, sort: "newest" as const };
  const { data: recentData, isLoading: recentLoading, isError: recentError, refetch: retryRecent } = useListRecordings(
    recentParams,
    { query: { queryKey: getListRecordingsQueryKey(recentParams), staleTime: 30_000, placeholderData: keepPreviousData } },
  );
  const popularParams = { limit: pageSize * 2, sort: "popular" as const };
  const { data: popularData, isLoading: popularLoading, isError: popularError, refetch: retryPopular } = useListRecordings(
    popularParams,
    { query: { queryKey: getListRecordingsQueryKey(popularParams), staleTime: 30_000, placeholderData: keepPreviousData } },
  );
  const recentlyWatched = useRecentlyWatched();
  // Global rail deliberately omits the per-user `exclude` so every visitor
  // shares one edge-cache entry; watched items are filtered just below.
  const { data: recData, isLoading: recLoading } = useListRecommendations(
    { limit: 16, mode: "blend" },
    { enabled: true, placeholderData: keepPreviousData, staleTime: 60_000 },
  );
  // Explicit subscriptions only — this is the sole per-user rail, and it is
  // empty for guests / users who follow nobody.
  const { data: newForYou = [] } = useQuery({
    queryKey: ["user", "new-for-you"],
    queryFn: () => userApi.getNewForYou(8, 14),
    enabled: !!user,
    staleTime: 60_000,
  });

  const { data: topPerformersData, isLoading: performersLoading } = useListPerformers(undefined, { staleTime: 30_000 });
  const topPerformers = topPerformersData?.performers ?? [];
  const { data: tags } = useListTags({ query: { queryKey: getListTagsQueryKey(), staleTime: 30_000 } });

  const recordings = (tab === "recent" ? recentData?.data : popularData?.data)?.filter(hasThumbnail).slice(0, pageSize);
  const continueWithThumbnails = continueWatching.filter((item) => hasThumbnail(cloudItemToRecording(parseCloudItem(item))));

  // Keep the rails disjoint from the grid above them so the page never shows
  // the same clip twice.
  const shownInFeed = (recordings ?? []).map((rec) => ({
    id: rec.id,
    username: rec.username,
    room_title: rec.room_title,
    filename: rec.filename,
  }));
  const recommendations = excludeAlreadyShown(
    (recData?.data ?? []).filter(hasThumbnail),
    shownInFeed,
  )
    .filter((rec) => !recentlyWatched.has(rec.id))
    .slice(0, 8);
  const followedRecordings = excludeAlreadyShown(
    (newForYou ?? []).filter(hasThumbnail),
    shownInFeed,
  )
    .filter((rec) => !recentlyWatched.has(rec.id))
    .slice(0, 4);

  const loading = tab === "recent" ? recentLoading : popularLoading;
  const feedError = tab === "recent" ? recentError : popularError;
  const retryFeed = tab === "recent" ? retryRecent : retryPopular;

  usePreloadRecordings(recordings);
  usePreloadRecordings(recommendations);

  const handleSearch = (e: React.FormEvent) => {
    e.preventDefault();
    if (search.trim()) {
      setLocation(`/browse?search=${encodeURIComponent(search.trim())}`);
    } else {
      setLocation("/browse");
    }
  };

  return (
    <Layout>
      {/* Compact archive hero — inspired by StripHub's simple title-first layout */}
      <section className="relative border-b border-border/50 px-4 sm:px-6 py-6 sm:py-7 overflow-hidden section-accent" style={{ fontFamily: '"Inter", ui-sans-serif, system-ui, sans-serif' }}>
        <div className="container mx-auto max-w-3xl text-center relative">
          <h1
            className="text-5xl font-semibold tracking-normal leading-[1.2] animate-fade-in-up"
            style={{ animationDelay: "0ms" }}
          >
            <span className="text-[#fc6087]">CHUG</span><span className="text-foreground">LII</span>
            <span className="sr-only"> — The Cam Archive</span>
          </h1>

          <p
            className="mt-1 text-lg font-light tracking-widest text-muted-foreground animate-fade-in-up"
            style={{ animationDelay: "60ms" }}
          >
            - The Cam Archive -
          </p>

          <p
            className="mt-2 text-xs sm:text-sm text-muted-foreground/75 animate-fade-in-up"
            style={{ animationDelay: "120ms" }}
          >
            Explore recordings and performer profiles.
          </p>

          <form
            onSubmit={handleSearch}
            role="search"
            aria-label="Search the recording archive"
            className="relative max-w-lg mx-auto mt-4 animate-fade-in-up"
            style={{ animationDelay: "180ms" }}
          >
            <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground/60" />
            <input
              type="search"
              placeholder="Search performers, recordings, or tags…"
              className="w-full h-10 bg-background/80 dark:bg-card/80 border border-border/60 hover:border-border focus:border-primary/60 rounded-lg pl-10 pr-24 text-sm outline-none transition-all duration-200 placeholder:text-muted-foreground/40 focus:ring-2 focus:ring-primary/10 focus:border-primary/50"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              aria-label="Search recordings"
            />
            <button
              type="submit"
              aria-label="Search archive"
              className="absolute right-1 top-1/2 -translate-y-1/2 h-8 px-3 border border-primary/30 text-primary text-xs font-semibold hover:border-primary/60 transition-colors rounded-md"
            >
              Search
            </button>
          </form>

          <nav
            aria-label="Archive shortcuts"
            className="mt-2.5 flex items-center justify-center gap-3 text-[11px] animate-fade-in-up"
            style={{ animationDelay: "240ms" }}
          >
            <Link href="/browse" className="text-primary font-semibold hover:text-primary/80 transition-colors">
              Latest
            </Link>
          </nav>
        </div>
      </section>

      {/* Continue Watching */}
      {user && continueWithThumbnails.length > 0 && (
        <section className="px-4 sm:px-6 py-10 relative overflow-hidden">
          <div className="container mx-auto">
            <div className="flex items-center justify-between mb-6">
              <div className="flex items-center gap-2">
                <div className="w-7 h-7 rounded-lg bg-primary/10 flex items-center justify-center">
                  <Clock className="w-3.5 h-3.5 text-primary" />
                </div>
                <h2 className="text-sm font-bold tracking-tight">Continue Watching</h2>
              </div>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-x-4 gap-y-6">
              {continueWithThumbnails.map((item, i) => {
                const rec = cloudItemToRecording(parseCloudItem(item));
                return (
                  <div key={item.recording_id}>
                    <VideoCard
                      recording={rec}
                      isWatched
                      progress={item.progress}
                      fetchPriority={i < 4 ? "high" : undefined}
                      showAdd
                    />
                  </div>
                );
              })}
            </div>
          </div>
        </section>
      )}

      {/* Recordings — tabs */}
      <section className="px-4 sm:px-6 py-14 relative overflow-hidden">
        <div className="container mx-auto">
          <div className="flex items-center justify-between mb-8">
            {/* Tabs */}
            <div className="flex items-center gap-1 bg-secondary dark:bg-white/[0.06] border border-border/50 rounded-lg p-0.5">
              <button
                onClick={() => setTab("recent")}
                aria-pressed={tab === "recent"}
                className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-all duration-200 ${
                  tab === "recent"
                    ? "border border-primary/60 text-primary"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <Clock className="w-3 h-3" />
                Recent
              </button>
              <button
                onClick={() => setTab("popular")}
                aria-pressed={tab === "popular"}
                className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-all duration-200 ${
                  tab === "popular"
                    ? "border border-primary/60 text-primary"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <TrendingUp className="w-3 h-3" />
                Most viewed
              </button>
            </div>

            <Link
              href={`/browse${tab === "popular" ? "?sort=popular" : ""}`}
              className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors group"
            >
              View all <ArrowRight className="w-3 h-3 transition-transform duration-200 group-hover:translate-x-0.5" />
            </Link>
          </div>

          {loading ? (
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-x-4 gap-y-8">
              {Array.from({ length: pageSize }).map((_, i) => (
                <VideoSkeleton key={i} />
              ))}
            </div>
          ) : feedError ? (
            <div className="py-20 text-center border border-border/40 rounded-xl bg-secondary/10 animate-fade-in-up">
              <div className="w-14 h-14 rounded-full bg-destructive/10 flex items-center justify-center mx-auto mb-4">
                <AlertCircle className="w-6 h-6 text-destructive/60" />
              </div>
              <p className="text-sm text-foreground mb-1">Couldn&apos;t load recordings.</p>
              <p className="text-xs text-muted-foreground/60 mb-5 max-w-xs mx-auto">
                There may be a temporary connection issue. Try loading this feed again.
              </p>
              <button
                type="button"
                onClick={() => void retryFeed()}
                className="inline-flex items-center gap-1.5 h-9 px-4 text-xs font-semibold text-primary border border-primary/30 hover:border-primary/60 rounded-lg transition-colors"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                Try again
              </button>
            </div>
          ) : recordings && recordings.length > 0 ? (
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-x-4 gap-y-8 animate-fade-in-up">
              {recordings.map((rec, i) => (
                <Fragment key={rec.id}>
                  <VideoCard recording={rec} fetchPriority={i < 4 ? "high" : undefined} isWatched={recentlyWatched.has(rec.id)} showAdd />
                  {isAdCard(recordings, i) && <AdGridCard />}
                </Fragment>
              ))}
            </div>
          ) : (
            <div className="py-20 text-center border border-border/40 rounded-xl bg-secondary/10 animate-fade-in-up">
              <div className="w-14 h-14 rounded-full bg-secondary/50 flex items-center justify-center mx-auto mb-4">
                <Clapperboard className="w-6 h-6 text-muted-foreground/20" />
              </div>
              <p className="text-sm text-muted-foreground mb-1">No recordings found.</p>
              <p className="text-xs text-muted-foreground/40 mb-5 max-w-xs mx-auto">
                {tab === "recent"
                  ? "New recordings will appear here as they're archived."
                  : "Most-viewed recordings will show here as they gain views."}
              </p>
              <Link
                href="/browse"
                className="inline-flex items-center gap-1.5 h-9 px-4 text-xs font-medium text-primary hover:text-primary/80 border border-primary/20 hover:border-primary/40 rounded-lg transition-colors"
              >
                Browse all recordings →
              </Link>
            </div>
          )}
        </div>
      </section>

      {/* New from performers you follow — explicit subscriptions only */}
      {user && followedRecordings.length > 0 && (
        <section className="border-t border-border/50 px-4 sm:px-6 py-14 relative overflow-hidden">
          <div className="container mx-auto relative">
            <div className="flex items-center justify-between mb-8">
              <div className="flex items-center gap-3">
                <div className="w-0.5 h-8 bg-primary/60 rounded-full shrink-0" aria-hidden="true" />
                <div>
                  <h2 className="flex items-center gap-2 text-xs uppercase tracking-[0.25em] text-muted-foreground font-semibold">
                    <Users className="w-3.5 h-3.5 text-primary" />
                    New from your performers
                  </h2>
                  <p className="text-[11px] text-muted-foreground/40 mt-0.5">
                    Latest uploads from people you follow
                  </p>
                </div>
              </div>
              <Link
                href="/performers"
                className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors group"
              >
                Manage follows <ArrowRight className="w-3 h-3 transition-transform duration-200 group-hover:translate-x-0.5" />
              </Link>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-x-4 gap-y-8 animate-fade-in-up">
              {followedRecordings.map((rec) => (
                <VideoCard key={rec.id} recording={rec} isWatched={false} showAdd />
              ))}
            </div>
          </div>
        </section>
      )}

      {/* Hot in the archive — global, non-personalised ranking */}
      {(recommendations.length > 0 || recLoading) && (
        <section className="border-t border-border/50 px-4 sm:px-6 py-14 relative overflow-hidden section-accent">
          <div className="container mx-auto relative">
            <div className="flex items-center justify-between mb-8">
              <div className="flex items-center gap-3">
                <div className="w-0.5 h-8 bg-primary/60 rounded-full shrink-0" aria-hidden="true" />
                <div>
                  <h2 className="flex items-center gap-2 text-xs uppercase tracking-[0.25em] text-muted-foreground font-semibold">
                    <Star className="w-3.5 h-3.5 text-primary" />
                    Hot in the archive
                  </h2>
                  <p className="text-[11px] text-muted-foreground/40 mt-0.5">
                    Ranked by freshness, popularity and quality
                  </p>
                </div>
              </div>
              <Link
                href="/browse?sort=relevant"
                className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors group"
              >
                See more <ArrowRight className="w-3 h-3 transition-transform duration-200 group-hover:translate-x-0.5" />
              </Link>
            </div>

            {recLoading ? (
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-x-4 gap-y-8">
                {Array.from({ length: 8 }).map((_, i) => (
                  <VideoSkeleton key={i} />
                ))}
              </div>
            ) : (
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-x-4 gap-y-8 animate-fade-in-up">
                {recommendations.map((rec, i) => (
                  <div key={rec.id}>
                    <VideoCard key={rec.id} recording={rec} isWatched={recentlyWatched.has(rec.id)} showAdd />
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>
      )}

      {/* Mid-page ad divider — 728×90 / 468×60 / 300×100 */}
      <section className="px-4 sm:px-6 py-6 border-t border-border/50">
        <div className="container mx-auto">
          <AdLeaderboard />
        </div>
      </section>

      {/* Top Performers — Circular avatars */}
      {(topPerformers.length > 0 || performersLoading) && (
        <section className="border-t border-border/50 px-4 sm:px-6 py-14 relative overflow-hidden section-accent">
          <div className="container mx-auto">
            <div className="flex items-center justify-between mb-8">
              <h2 className="flex items-center gap-2 text-xs uppercase tracking-[0.25em] text-muted-foreground font-semibold">
                <Users className="w-3.5 h-3.5 text-primary" />
                Top Performers
              </h2>
              <Link
                href="/performers"
                className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors group"
              >
                Directory <ArrowRight className="w-3 h-3 transition-transform duration-200 group-hover:translate-x-0.5" />
              </Link>
            </div>
            {performersLoading ? (
              <div className="grid grid-cols-4 sm:grid-cols-5 md:grid-cols-6 lg:grid-cols-8 xl:grid-cols-10 gap-y-8 gap-x-2 justify-items-center place-items-center">
                {Array.from({ length: 10 }).map((_, i) => (
                  <div key={i} className="flex flex-col items-center gap-2.5">
                    <Skeleton className="w-[72px] h-[72px] sm:w-[82px] sm:h-[82px] rounded-full" />
                    <Skeleton className="w-16 h-3" />
                  </div>
                ))}
              </div>
            ) : (
              <div className="grid grid-cols-4 sm:grid-cols-5 md:grid-cols-6 lg:grid-cols-8 xl:grid-cols-10 gap-y-8 gap-x-2 justify-items-center place-items-center animate-fade-in-up">
                {topPerformers.slice(0, 20).map((perf, i) => (
                  <div key={perf.username}>
                    <PerformerCard performer={perf} variant="circle" fetchPriority={i < 4 ? "high" : undefined} />
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>
      )}


      {/* Popular Tags */}
      {Array.isArray(tags) && tags.length > 0 && (
        <section className="border-t border-border/50 px-4 sm:px-6 py-14 relative overflow-hidden">
          <div className="container mx-auto relative">
            <div className="flex items-center justify-between mb-8">
              <h2 className="flex items-center gap-2 text-xs uppercase tracking-[0.25em] text-muted-foreground font-semibold">
                <Tags className="w-3.5 h-3.5 text-primary" />
                Browse by Tag
              </h2>
              <Link
                href="/tags"
                className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors group"
              >
                All tags <ArrowRight className="w-3 h-3 transition-transform duration-200 group-hover:translate-x-0.5" />
              </Link>
            </div>
            <div className="flex flex-wrap gap-2">
              {tags.slice(0, 40).map(({ tag, count }) => (
                <Link
                  key={tag}
                  href={`/browse?tags=${encodeURIComponent(tag)}`}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs border border-border/60 text-muted-foreground hover:border-primary/50 hover:text-primary hover:bg-primary/5 transition-all rounded-lg dark:bg-card"
                >
                  {tag}
                  <span className="text-[10px] text-muted-foreground/50 font-medium">{count}</span>
                </Link>
              ))}
            </div>
          </div>
        </section>
      )}


    </Layout>
  );
}

// asset-cache-bust: 2026-11-25T2 (poisoned /assets/* immutable entries)

if (typeof window !== "undefined") { (window as unknown as { __chunkBuilds?: Record<string, number> }).__chunkBuilds = { b2: 1 }; }
