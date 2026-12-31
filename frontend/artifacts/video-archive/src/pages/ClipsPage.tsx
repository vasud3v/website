import { useEffect, useMemo, useState } from "react";
import { Link, useSearch } from "wouter";
import {
  ArrowClockwise,
  CircleNotch,
  Eye,
  FilmStrip,
  Heart,
  Play,
  WarningCircle,
} from "@phosphor-icons/react";
import { Layout } from "@/components/Layout";
import { ClipPlayerModal } from "@/components/ClipPlayerModal";
import { ReportClipDialog, type ReportableClip } from "@/components/ReportClipDialog";
import { Button } from "@/components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useAuth } from "@/contexts/AuthContext";
import {
  buildClipMirrors,
  clipKindLabel,
  formatClipViews,
  usePublicClip,
  usePublicClips,
  type PerformerClip,
  type PublicClipSort,
} from "@/lib/clips";
import { proxyUrl } from "@/lib/proxy-url";
import { formatDuration, formatRelativeTime } from "@/lib/formatters";
import { cn } from "@/lib/utils";

const KIND_OPTIONS = [
  { value: "all", label: "All clips" },
  { value: "auto_highlight", label: "Spotlights" },
  { value: "auto_moment", label: "Auto moments" },
  { value: "user_clip", label: "Fan clips" },
  { value: "showreel", label: "Showreels" },
] as const;

const KIND_VALUES = new Set(KIND_OPTIONS.map((option) => option.value));
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function posterFor(clip: PerformerClip): string | null {
  return proxyUrl(clip.thumb_url) ?? proxyUrl(clip.recording?.thumbnail_url ?? null);
}

/**
 * Public clip discovery feed. Supports filtering by kind, popular/new sorting,
 * optional performer filtering via `?performer=`, and direct clip sharing /
 * deep links through `?clip=<uuid>`.
 */
export default function ClipsPage() {
  const searchString = useSearch();
  const searchParams = useMemo(() => new URLSearchParams(searchString), [searchString]);
  const { user, session } = useAuth();
  const accessToken = session?.access_token ?? null;
  const viewerId = user?.id ?? null;

  const rawSort = searchParams.get("sort");
  const initialSort: PublicClipSort =
    rawSort === "new" || rawSort === "popular" || rawSort === "trending" || rawSort === "liked"
      ? rawSort
      : "trending";
  const rawKind = searchParams.get("kind") ?? "all";
  const initialKind = KIND_VALUES.has(rawKind as (typeof KIND_OPTIONS)[number]["value"])
    ? rawKind
    : "all";
  const performerFilter = (searchParams.get("performer") ?? "").trim().toLowerCase();
  const rawDeepClip = (searchParams.get("clip") ?? "").trim();
  const deepClipId = UUID_RE.test(rawDeepClip) ? rawDeepClip : null;

  const [sort, setSort] = useState<PublicClipSort>(initialSort);
  const [kind, setKind] = useState<string>(initialKind);
  const [activeId, setActiveId] = useState<string | null>(deepClipId);
  const [reportClip, setReportClip] = useState<ReportableClip | null>(null);
  const [viewOverrides, setViewOverrides] = useState<Record<string, number>>({});
  const [likeOverrides, setLikeOverrides] = useState<Record<string, { liked: boolean; count: number }>>({});

  useEffect(() => {
    if (deepClipId) setActiveId(deepClipId);
  }, [deepClipId]);

  const {
    data,
    isLoading,
    isError,
    error,
    refetch,
    hasNextPage,
    fetchNextPage,
    isFetchingNextPage,
    isFetching,
  } = usePublicClips({
    kind,
    sort,
    performer: performerFilter || undefined,
    limit: 24,
    accessToken,
    viewerId,
  });

  const clips = useMemo(() => {
    const rows = data?.pages.flatMap((page) => page.clips) ?? [];
    return rows.filter((clip) => buildClipMirrors(clip).length > 0);
  }, [data]);
  const total = data?.pages[0]?.total ?? clips.length;

  const listClip = activeId ? clips.find((clip) => clip.id === activeId) ?? null : null;
  const needsSingle = Boolean(activeId && !listClip);
  const {
    data: singleClip,
    isLoading: singleLoading,
    isError: singleError,
  } = usePublicClip(needsSingle ? activeId : null, { accessToken, viewerId });

  const withOverride = (clip: PerformerClip): PerformerClip => {
    const view = viewOverrides[clip.id];
    const like = likeOverrides[clip.id];
    const viewChanged = view != null && view !== clip.view_count;
    if (!viewChanged && !like) return clip;
    return {
      ...clip,
      ...(viewChanged ? { view_count: view } : {}),
      ...(like ? { liked_by_me: like.liked, like_count: like.count } : {}),
    };
  };

  const activeClip = listClip
    ? withOverride(listClip)
    : singleClip
      ? withOverride(singleClip)
      : null;

  const hasActiveFilter = kind !== "all" || sort !== "trending" || Boolean(performerFilter);

  return (
    <Layout>
      <div className="container mx-auto px-4 sm:px-6 py-8">
        <div className="flex items-start justify-between gap-4 flex-wrap mb-6">
          <div>
            <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.2em] text-amber-400 mb-2">
              <FilmStrip size={14} weight="duotone" />
              Clip feed
            </div>
            <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-foreground">Clips</h1>
            <p className="text-sm text-muted-foreground mt-1.5 max-w-2xl">
              Short moments, auto-detected highlights, showreels, and fan-cut clips from across the
              archive. Sign in to like clips or report one for moderation.
            </p>
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void refetch()}
            disabled={isFetching}
          >
            <ArrowClockwise size={14} className={isFetching ? "animate-spin" : ""} />
            Refresh
          </Button>
        </div>

        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between mb-5">
          <Tabs value={sort} onValueChange={(value) => setSort(value as PublicClipSort)}>
            <TabsList>
              <TabsTrigger value="trending">Trending</TabsTrigger>
              <TabsTrigger value="popular">Popular</TabsTrigger>
              <TabsTrigger value="new">Newest</TabsTrigger>
              <TabsTrigger value="liked">Top liked</TabsTrigger>
            </TabsList>
          </Tabs>

          <div className="flex items-center gap-1.5 flex-wrap" aria-label="Filter clips by kind">
            {KIND_OPTIONS.map((option) => {
              const active = kind === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => setKind(option.value)}
                  aria-pressed={active}
                  className={cn(
                    "h-8 px-3 rounded-lg border text-xs font-medium transition-colors cursor-pointer",
                    active
                      ? "border-amber-400/50 bg-amber-400/15 text-amber-300"
                      : "border-border/60 text-muted-foreground hover:text-foreground hover:border-border",
                  )}
                >
                  {option.label}
                </button>
              );
            })}
          </div>
        </div>

        {performerFilter && (
          <div className="flex items-center gap-2 text-xs text-muted-foreground mb-4">
            <span>
              Showing clips for performer{" "}
              <span className="font-semibold text-foreground">{performerFilter}</span>
            </span>
            <Link href="/clips" className="text-primary hover:underline">
              Clear
            </Link>
          </div>
        )}

        {isError && (
          <div className="py-16 text-center border border-destructive/30 rounded-xl bg-destructive/5 mb-6">
            <WarningCircle size={32} weight="duotone" className="mx-auto text-destructive/60 mb-3" />
            <p className="text-sm font-medium text-foreground">Couldn&apos;t load clips.</p>
            <p className="text-xs text-muted-foreground/70 mt-1 mb-4">
              {error instanceof Error ? error.message : "Please try again in a moment."}
            </p>
            <Button variant="outline" size="sm" onClick={() => void refetch()}>
              <ArrowClockwise size={13} />
              Try again
            </Button>
          </div>
        )}

        {isLoading ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
            {Array.from({ length: 12 }).map((_, index) => (
              <div key={index} className="space-y-2.5">
                <div className="w-full aspect-video rounded-lg bg-muted/40 animate-pulse" />
                <div className="h-3 w-2/3 rounded bg-muted/40 animate-pulse" />
                <div className="h-3 w-1/2 rounded bg-muted/30 animate-pulse" />
              </div>
            ))}
          </div>
        ) : clips.length === 0 && !isError ? (
          <div className="py-20 text-center border border-border/40 rounded-xl bg-card/40">
            <FilmStrip size={34} weight="duotone" className="mx-auto text-muted-foreground/40 mb-3" />
            <h2 className="text-base font-bold text-foreground mb-1">No clips found</h2>
            <p className="text-xs text-muted-foreground/70 max-w-sm mx-auto mb-5">
              {hasActiveFilter
                ? "Try a different kind or sort order."
                : "Clips appear here once recordings are processed or viewers cut them."}
            </p>
            {hasActiveFilter && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setKind("all");
                  setSort("trending");
                }}
              >
                Clear filters
              </Button>
            )}
          </div>
        ) : clips.length > 0 ? (
          <>
            <p className="text-xs text-muted-foreground mb-3">
              {total.toLocaleString()} clip{total === 1 ? "" : "s"}
              {isFetching && !isFetchingNextPage ? " · refreshing…" : ""}
            </p>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
              {clips.map((clip) => {
                const poster = posterFor(clip);
                const views = viewOverrides[clip.id] ?? clip.view_count;
                const likes = likeOverrides[clip.id]?.count ?? clip.like_count;
                const startLabel =
                  clip.start_sec > 0 ? `@ ${formatDuration(Math.floor(clip.start_sec))}` : null;
                return (
                  <article
                    key={clip.id}
                    className="group rounded-xl border border-border/50 bg-card overflow-hidden flex flex-col"
                  >
                    <button
                      type="button"
                      onClick={() => setActiveId(clip.id)}
                      aria-label={`Play ${clipKindLabel(clip)} clip from ${clip.performer_username}, ${formatDuration(Math.round(clip.duration_sec))}, ${views} views, ${likes} likes`}
                      className="relative block w-full aspect-video bg-black overflow-hidden focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary cursor-pointer"
                    >
                      {poster ? (
                        <img
                          src={poster}
                          alt=""
                          loading="lazy"
                          decoding="async"
                          referrerPolicy="no-referrer"
                          className="absolute inset-0 w-full h-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
                        />
                      ) : (
                        <span className="absolute inset-0 flex items-center justify-center bg-secondary">
                          <FilmStrip size={28} weight="duotone" className="text-muted-foreground/30" />
                        </span>
                      )}
                      <span className="absolute inset-0 bg-gradient-to-t from-black/75 via-black/0 to-black/25" />

                      <span className="absolute top-1.5 left-1.5 z-10 px-1.5 py-0.5 rounded bg-black/70 backdrop-blur-sm border border-white/10 text-[10px] font-semibold text-amber-300">
                        {clipKindLabel(clip)}
                      </span>

                      <span className="absolute top-1.5 right-1.5 z-10 inline-flex items-center gap-1.5 px-1.5 py-0.5 rounded bg-black/70 backdrop-blur-sm border border-white/10 text-[10px] font-medium text-white/85 tabular-nums">
                        <span className="inline-flex items-center gap-1">
                          <Eye size={11} weight="regular" className="text-white/65" />
                          {formatClipViews(views)}
                        </span>
                        <span className="inline-flex items-center gap-1">
                          <Heart size={11} weight="regular" className="text-rose-300/80" />
                          {formatClipViews(likes)}
                        </span>
                      </span>

                      <span className="absolute inset-0 z-10 flex items-center justify-center">
                        <span className="w-10 h-10 rounded-full bg-black/65 group-hover:bg-amber-400 group-hover:text-black text-white flex items-center justify-center backdrop-blur-sm border border-white/15 transition-colors">
                          <Play size={16} weight="fill" />
                        </span>
                      </span>

                      <span className="absolute bottom-1.5 right-1.5 z-10 px-1.5 py-0.5 rounded bg-black/75 border border-white/10 text-[10px] font-semibold text-white tabular-nums">
                        {formatDuration(Math.round(clip.duration_sec))}
                      </span>
                      {startLabel && (
                        <span className="absolute bottom-1.5 left-1.5 z-10 px-1.5 py-0.5 rounded bg-black/60 text-[10px] font-medium text-white/80 tabular-nums">
                          {startLabel}
                        </span>
                      )}
                    </button>

                    <div className="p-3 flex-1 flex flex-col gap-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <Link
                          href={`/performers/${encodeURIComponent(clip.performer_username)}`}
                          className="text-sm font-semibold text-foreground hover:text-primary transition-colors truncate"
                        >
                          {clip.performer_username}
                        </Link>
                        <span className="inline-flex items-center gap-2 text-[11px] text-muted-foreground tabular-nums shrink-0">
                          <span className="inline-flex items-center gap-1">
                            <Eye size={11} />
                            {formatClipViews(views)}
                          </span>
                          <span className="inline-flex items-center gap-1">
                            <Heart size={11} className="text-rose-400/80" />
                            {formatClipViews(likes)}
                          </span>
                        </span>
                      </div>
                      <p className="text-[11px] text-muted-foreground truncate">
                        {clip.recording?.room_title || "Clip"}
                      </p>
                      <p className="text-[11px] text-muted-foreground/60 tabular-nums">
                        {clip.created_at ? formatRelativeTime(clip.created_at) : ""}
                        {sort === "trending" && (clip.recent_views ?? 0) > 0 && (
                          <span className="text-amber-400/90">
                            {" "}
                            · {formatClipViews(clip.recent_views)} this week
                          </span>
                        )}
                      </p>
                    </div>
                  </article>
                );
              })}
            </div>

            {hasNextPage && (
              <div className="flex justify-center mt-8">
                <Button
                  variant="outline"
                  onClick={() => void fetchNextPage()}
                  disabled={isFetchingNextPage}
                >
                  {isFetchingNextPage ? (
                    <>
                      <CircleNotch size={14} className="animate-spin" />
                      Loading more…
                    </>
                  ) : (
                    "Load more clips"
                  )}
                </Button>
              </div>
            )}
          </>
        ) : null}
      </div>

      {activeId && !activeClip && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 backdrop-blur-sm p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Loading clip"
          onClick={() => setActiveId(null)}
        >
          <div className="flex flex-col items-center gap-3 text-center" onClick={(e) => e.stopPropagation()}>
            {singleLoading ? (
              <>
                <CircleNotch size={26} className="animate-spin text-amber-300" />
                <span className="text-xs text-white/75">Loading clip…</span>
              </>
            ) : (
              <>
                <WarningCircle size={28} weight="duotone" className="text-rose-300" />
                <span className="text-sm font-medium text-white">
                  {singleError ? "Couldn't load this clip." : "This clip is unavailable."}
                </span>
              </>
            )}
            <button
              type="button"
              onClick={() => setActiveId(null)}
              className="h-8 px-3 rounded-md border border-white/20 text-xs text-white/80 hover:text-white hover:border-white/40 transition-colors cursor-pointer"
            >
              Close
            </button>
          </div>
        </div>
      )}

      <ClipPlayerModal
        clip={activeClip}
        onClose={() => setActiveId(null)}
        onReport={(clip) => {
          setReportClip({ id: clip.id, performer_username: clip.performer_username });
          setActiveId(null);
        }}
        onViewCount={(clipId, count) =>
          setViewOverrides((current) => ({ ...current, [clipId]: count }))
        }
        onLikeChange={(clipId, liked, count) =>
          setLikeOverrides((current) => ({ ...current, [clipId]: { liked, count } }))
        }
      />

      <ReportClipDialog
        clip={reportClip}
        open={!!reportClip}
        onOpenChange={(open) => {
          if (!open) setReportClip(null);
        }}
      />
    </Layout>
  );
}
