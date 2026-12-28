import {
  useListRecordings,
  useListTags,
  getListRecordingsQueryKey,
  getListTagsQueryKey,
} from "@workspace/api-client-react";
import { useListPerformers, useListRecommendations } from "@/lib/api";
import { Link } from "wouter";
import { Layout } from "@/components/Layout";
import { VideoCard } from "@/components/VideoCard";
import { AdGridCard } from "@/components/ads/AdGridCard";
import { isAdCard } from "@/lib/ad-creatives";
import { PerformerCard } from "@/components/PerformerCard";
import { RisingPerformersShelf } from "@/components/RisingPerformersShelf";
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
import { ArrowRight, TrendingUp, Clock, Users, Tags, Clapperboard, Star, AlertCircle, RefreshCw } from "lucide-react";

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

function SectionHeader({
  icon,
  title,
  subtitle,
  href,
  ctaLabel,
}: {
  icon: React.ReactNode;
  title: string;
  subtitle?: string;
  href?: string;
  ctaLabel?: string;
}) {
  return (
    <div className="flex items-end justify-between gap-4 mb-6">
      <div className="min-w-0">
        <div className="flex items-center gap-2.5">
          <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary ring-1 ring-inset ring-primary/15">
            {icon}
          </span>
          <h2 className="truncate text-base font-semibold tracking-tight text-foreground sm:text-lg">
            {title}
          </h2>
        </div>
        {subtitle && (
          <p className="mt-1 pl-[38px] text-xs text-muted-foreground">
            {subtitle}
          </p>
        )}
      </div>

      {href && ctaLabel && (
        <Link
          href={href}
          className="group inline-flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium text-muted-foreground transition-colors duration-200 hover:bg-secondary/80 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
        >
          {ctaLabel}
          <ArrowRight className="h-3.5 w-3.5 transition-transform duration-200 group-hover:translate-x-0.5" />
        </Link>
      )}
    </div>
  );
}

export default function Home() {
  const [tab, setTab] = useState<Tab>("recent");
  const { user } = useAuth();

  // Slow links get a lighter grid: 12 items instead of 16. Re-evaluates live
  // (Network API change / measured thumbnail speed / Data Saver toggle).
  const isConstrained = useConnectionConstrained();
  const pageSize = isConstrained ? 12 : 16;

  const { data: continueWatching = [] } = useQuery({
    queryKey: ["user", "continue-watching"],
    queryFn: () => userApi.getContinueWatching(8),
    enabled: !!user,
    staleTime: 60_000,
  });
  const fetchLimit = pageSize + 10;
  const recentParams = { limit: fetchLimit, sort: "newest" as const };
  const { data: recentData, isLoading: recentLoading, isError: recentError, refetch: retryRecent } = useListRecordings(
    recentParams,
    { query: { queryKey: getListRecordingsQueryKey(recentParams), staleTime: 30_000, placeholderData: keepPreviousData } },
  );
  const popularParams = { limit: fetchLimit, sort: "popular" as const };
  const { data: popularData, isLoading: popularLoading, isError: popularError, refetch: retryPopular } = useListRecordings(
    popularParams,
    {
      query: {
        queryKey: getListRecordingsQueryKey(popularParams),
        staleTime: 30_000,
        placeholderData: keepPreviousData,
        enabled: tab === "popular",
      },
    },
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
  const { data: recentPerformersData, isLoading: recentPerformersLoading } = useListPerformers(
    { sort: "recent", limit: 36 },
    { staleTime: 60_000 },
  );
  const topPerformerNames = new Set(topPerformers.slice(0, 10).map((p) => p.username));
  const risingPerformers = (recentPerformersData?.performers ?? [])
    .filter((p) => Boolean(p.latest_thumbnail || p.sprite_url) && !topPerformerNames.has(p.username))
    .slice(0, 16);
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

  return (
    <Layout>
      {/* Clean native archive header — zero mismatched banner imagery */}
      <section className="relative overflow-hidden border-b border-border/40 bg-card/25 px-4 sm:px-6 py-7 sm:py-9 section-accent">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_60%_100%_at_50%_0%,rgba(220,38,38,0.08),transparent_68%)] dark:bg-[radial-gradient(ellipse_60%_100%_at_50%_0%,rgba(220,38,38,0.14),transparent_68%)]"
        />
        <div className="container relative mx-auto flex flex-col gap-5 sm:flex-row sm:items-end sm:justify-between">
          <div className="max-w-xl">
            <p className="mb-2 inline-flex items-center gap-2 text-[10px] font-semibold uppercase tracking-[0.22em] text-primary">
              <span className="h-1.5 w-1.5 rounded-full bg-primary" aria-hidden="true" />
              18+ Adults Only · Public Index
            </p>
            <h1
              className="text-2xl font-bold tracking-tight text-foreground sm:text-3xl lg:text-4xl"
              style={{
                fontFamily: '"Montserrat Alternates", "Inter", ui-sans-serif, system-ui, sans-serif',
              }}
            >
              The Cam Archive
            </h1>
            <p className="mt-2 text-xs leading-relaxed text-muted-foreground sm:text-sm">
              Explore archived recordings, performer directories, and curated playlists in one fast, dark-first index.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5 shrink-0">
            <Link
              href="/browse"
              className="group inline-flex h-10 items-center gap-2 rounded-lg bg-primary px-4 text-xs font-semibold text-primary-foreground shadow-sm transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60 focus-visible:ring-offset-2 focus-visible:ring-offset-background"
            >
              Browse Archive
              <ArrowRight className="h-3.5 w-3.5 transition-transform duration-200 group-hover:translate-x-0.5" />
            </Link>
            <Link
              href="/performers"
              className="inline-flex h-10 items-center gap-2 rounded-lg border border-border/70 bg-background/60 px-4 text-xs font-semibold text-foreground transition-colors hover:border-primary/40 hover:bg-secondary/60 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60 focus-visible:ring-offset-2 focus-visible:ring-offset-background dark:border-white/10 dark:bg-white/[0.04]"
            >
              <Users className="h-3.5 w-3.5" />
              Performers
            </Link>
          </div>
        </div>
      </section>

      {/* Continue Watching */}
      {user && continueWithThumbnails.length > 0 && (
        <section className="px-4 sm:px-6 pt-8 pb-4">
          <div className="container mx-auto">
            <SectionHeader
              icon={<Clock className="w-3.5 h-3.5" />}
              title="Continue Watching"
              subtitle="Pick up right where you left off"
              href="/history"
              ctaLabel="History"
            />
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-x-4 gap-y-6">
              {continueWithThumbnails.map((item, i) => {
                const rec = cloudItemToRecording(parseCloudItem(item));
                return (
                  <VideoCard
                    key={item.recording_id}
                    recording={rec}
                    isWatched
                    progress={item.progress}
                    fetchPriority={i < 4 ? "high" : undefined}
                    showAdd
                  />
                );
              })}
            </div>
          </div>
        </section>
      )}

      {/* Primary Feed — Recent / Most viewed */}
      <section className="px-4 sm:px-6 py-8 sm:py-10 relative">
        <div className="container mx-auto">
          <div className="flex flex-wrap items-center justify-between gap-3 mb-6">
            {/* Segmented tab control with clear active elevation */}
            <div
              role="group"
              aria-label="Sort recordings"
              className="inline-flex items-center gap-1 rounded-xl border border-border/60 bg-secondary/70 p-1 dark:border-white/[0.08] dark:bg-white/[0.04]"
            >
              <button
                type="button"
                onClick={() => setTab("recent")}
                aria-pressed={tab === "recent"}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-semibold transition-all duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 ${
                  tab === "recent"
                    ? "bg-background text-foreground shadow-sm ring-1 ring-inset ring-border/70 dark:bg-card dark:ring-white/10"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <Clock className={`w-3.5 h-3.5 ${tab === "recent" ? "text-primary" : ""}`} />
                Recent
              </button>
              <button
                type="button"
                onClick={() => setTab("popular")}
                aria-pressed={tab === "popular"}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-semibold transition-all duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 ${
                  tab === "popular"
                    ? "bg-background text-foreground shadow-sm ring-1 ring-inset ring-border/70 dark:bg-card dark:ring-white/10"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <TrendingUp className={`w-3.5 h-3.5 ${tab === "popular" ? "text-primary" : ""}`} />
                Most viewed
              </button>
            </div>

            <Link
              href={`/browse${tab === "popular" ? "?sort=popular" : ""}`}
              className="group inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium text-muted-foreground transition-colors duration-200 hover:bg-secondary/80 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
            >
              View all
              <ArrowRight className="h-3.5 w-3.5 transition-transform duration-200 group-hover:translate-x-0.5" />
            </Link>
          </div>

          {loading ? (
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-x-4 gap-y-7">
              {Array.from({ length: pageSize }).map((_, i) => (
                <VideoSkeleton key={i} />
              ))}
            </div>
          ) : feedError ? (
            <div className="py-16 text-center border border-border/50 rounded-2xl bg-card/40 animate-fade-in-up">
              <div className="w-12 h-12 rounded-xl bg-destructive/10 flex items-center justify-center mx-auto mb-4">
                <AlertCircle className="w-5 h-5 text-destructive" />
              </div>
              <p className="text-sm font-medium text-foreground mb-1">Couldn&apos;t load recordings.</p>
              <p className="text-xs text-muted-foreground mb-5 max-w-xs mx-auto">
                There may be a temporary connection issue. Try loading this feed again.
              </p>
              <button
                type="button"
                onClick={() => void retryFeed()}
                className="inline-flex items-center gap-1.5 h-9 px-4 text-xs font-semibold text-primary-foreground bg-primary hover:bg-primary/90 rounded-lg transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                Try again
              </button>
            </div>
          ) : recordings && recordings.length > 0 ? (
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-x-4 gap-y-7 animate-fade-in-up">
              {recordings.map((rec, i) => (
                <Fragment key={rec.id}>
                  <VideoCard recording={rec} fetchPriority={i < 4 ? "high" : undefined} isWatched={recentlyWatched.has(rec.id)} showAdd />
                  {isAdCard(recordings, i) && <AdGridCard />}
                </Fragment>
              ))}
            </div>
          ) : (
            <div className="py-16 text-center border border-border/50 rounded-2xl bg-card/40 animate-fade-in-up">
              <div className="w-12 h-12 rounded-xl bg-secondary/60 flex items-center justify-center mx-auto mb-4">
                <Clapperboard className="w-5 h-5 text-muted-foreground" />
              </div>
              <p className="text-sm font-medium text-foreground mb-1">No recordings found.</p>
              <p className="text-xs text-muted-foreground mb-5 max-w-xs mx-auto">
                {tab === "recent"
                  ? "New recordings will appear here as they're archived."
                  : "Most-viewed recordings will show here as they gain views."}
              </p>
              <Link
                href="/browse"
                className="inline-flex items-center gap-1.5 h-9 px-4 text-xs font-semibold text-primary border border-primary/30 hover:border-primary/60 hover:bg-primary/5 rounded-lg transition-colors"
              >
                Browse all recordings →
              </Link>
            </div>
          )}
        </div>
      </section>

      {/* New from performers you follow — explicit subscriptions only */}
      {user && followedRecordings.length > 0 && (
        <section className="px-4 sm:px-6 py-10 sm:py-12 bg-card/25 dark:bg-white/[0.015]">
          <div className="container mx-auto">
            <SectionHeader
              icon={<Users className="w-3.5 h-3.5" />}
              title="New from your performers"
              subtitle="Latest uploads from profiles you follow"
              href="/following"
              ctaLabel="Manage follows"
            />
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-x-4 gap-y-7 animate-fade-in-up">
              {followedRecordings.map((rec) => (
                <VideoCard key={rec.id} recording={rec} isWatched={false} showAdd />
              ))}
            </div>
          </div>
        </section>
      )}

      {/* Hot in the archive — global, non-personalised ranking */}
      {(recommendations.length > 0 || recLoading) && (
        <section className="px-4 sm:px-6 py-10 sm:py-12 relative overflow-hidden section-accent">
          <div className="container mx-auto relative">
            <SectionHeader
              icon={<Star className="w-3.5 h-3.5" />}
              title="Hot in the archive"
              subtitle="Ranked by freshness, popularity and quality"
              href="/browse?sort=relevant"
              ctaLabel="See more"
            />

            {recLoading ? (
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-x-4 gap-y-7">
                {Array.from({ length: 8 }).map((_, i) => (
                  <VideoSkeleton key={i} />
                ))}
              </div>
            ) : (
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-x-4 gap-y-7 animate-fade-in-up">
                {recommendations.map((rec) => (
                  <VideoCard key={rec.id} recording={rec} isWatched={recentlyWatched.has(rec.id)} showAdd />
                ))}
              </div>
            )}
          </div>
        </section>
      )}

      {/* Mid-page ad divider — 728×90 / 468×60 / 300×100 */}
      <section className="px-4 sm:px-6 py-6">
        <div className="container mx-auto">
          <AdLeaderboard />
        </div>
      </section>

      {/* Rising & Fresh Performers — Portrait editorial shelf */}
      <RisingPerformersShelf
        performers={risingPerformers}
        loading={recentPerformersLoading}
        onSeeAllHref="/performers"
      />

      {/* Top Performers — Circular avatars */}
      {(topPerformers.length > 0 || performersLoading) && (
        <section className="px-4 sm:px-6 py-10 sm:py-12 bg-card/25 dark:bg-white/[0.015]">
          <div className="container mx-auto">
            <SectionHeader
              icon={<Users className="w-3.5 h-3.5" />}
              title="Top Performers"
              subtitle="Most archived creators in the directory"
              href="/performers"
              ctaLabel="Directory"
            />
            {performersLoading ? (
              <div className="grid grid-cols-4 sm:grid-cols-5 md:grid-cols-6 lg:grid-cols-8 xl:grid-cols-10 gap-y-7 gap-x-2 justify-items-center place-items-center">
                {Array.from({ length: 10 }).map((_, i) => (
                  <div key={i} className="flex flex-col items-center gap-2.5">
                    <Skeleton className="w-[72px] h-[72px] sm:w-[82px] sm:h-[82px] rounded-full" />
                    <Skeleton className="w-16 h-3" />
                  </div>
                ))}
              </div>
            ) : (
              <div className="grid grid-cols-4 sm:grid-cols-5 md:grid-cols-6 lg:grid-cols-8 xl:grid-cols-10 gap-y-7 gap-x-2 justify-items-center place-items-center animate-fade-in-up">
                {topPerformers.slice(0, 20).map((perf, i) => (
                  <PerformerCard key={perf.username} performer={perf} variant="circle" fetchPriority={i < 4 ? "high" : undefined} />
                ))}
              </div>
            )}
          </div>
        </section>
      )}

      {/* Popular Tags */}
      {Array.isArray(tags) && tags.length > 0 && (
        <section className="px-4 sm:px-6 py-10 sm:py-12">
          <div className="container mx-auto">
            <SectionHeader
              icon={<Tags className="w-3.5 h-3.5" />}
              title="Browse by Tag"
              subtitle="Filter recordings by category and topic"
              href="/tags"
              ctaLabel="All tags"
            />
            <div className="flex flex-wrap gap-2">
              {tags.slice(0, 40).map(({ tag, count }) => (
                <Link
                  key={tag}
                  href={`/browse?tags=${encodeURIComponent(tag)}`}
                  className="inline-flex items-center gap-1.5 rounded-full border border-border/60 bg-background/60 px-3.5 py-1.5 text-xs font-medium text-foreground/80 transition-all duration-200 hover:border-primary/50 hover:bg-primary/5 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 dark:bg-card/80 dark:border-white/[0.08]"
                >
                  {tag}
                  <span className="text-[10px] tabular-nums text-muted-foreground">{count}</span>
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
