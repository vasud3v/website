import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "wouter";
import { ChevronLeft, ChevronRight, Sparkles } from "lucide-react";
import { OptimizedImage, ImageUnavailable } from "@/components/ui/optimized-image";
import { Skeleton } from "@/components/ui/skeleton";
import { SpriteSlideshow } from "@/components/SpriteSlideshow";
import { PlatformBadge } from "@/components/PlatformBadge";
import { useHoverPreview } from "@/hooks/use-hover-preview";
import { getSpriteGrid } from "@/lib/sprite-grid";
import { proxySpriteUrl, proxyUrl } from "@/lib/proxy-url";
import { prefetchRoute } from "@/lib/route-chunks";
import type { Performer } from "@/lib/api";

interface RisingPerformersShelfProps {
  performers: Performer[];
  loading: boolean;
  onSeeAllHref?: string;
}

function formatCompactCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function formatRelativeRecency(iso?: string | null): string | null {
  if (!iso) return null;
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return null;
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 3600) return `${Math.max(1, Math.floor(diffSec / 60))}m ago`;
  if (diffSec < 86_400) return `${Math.floor(diffSec / 3600)}h ago`;
  const days = Math.floor(diffSec / 86_400);
  if (days < 30) return `${days}d ago`;
  const months = Math.floor(days / 30);
  return `${months}mo ago`;
}

function formatGenderLabel(gender?: string | null): string | null {
  if (!gender) return null;
  const g = gender.trim().toLowerCase();
  if (g === "f" || g === "female" || g === "females") return "Female";
  if (g === "m" || g === "male") return "Male";
  if (g === "c" || g === "couple" || g === "malefemale") return "Couple";
  if (g === "g" || g === "group") return "Group";
  if (g === "t" || g === "trans" || g === "transgender") return "Trans";
  return null;
}

const RisingPerformerCard = memo(function RisingPerformerCard({
  performer,
  fetchPriority = "low",
}: {
  performer: Performer;
  fetchPriority?: "high" | "low" | "auto";
}) {
  const candidates = useMemo(() => {
    const raw =
      performer.fallback_images && performer.fallback_images.length > 0
        ? performer.fallback_images
        : [performer.latest_thumbnail, performer.sprite_url];
    return raw
      .map((u) => proxyUrl(u))
      .filter((u): u is string => !!u);
  }, [performer.fallback_images, performer.latest_thumbnail, performer.sprite_url]);

  const [imgIndex, setImgIndex] = useState(0);
  useEffect(() => {
    setImgIndex(0);
  }, [performer.username]);

  const imageUrl = candidates[Math.min(imgIndex, candidates.length - 1)] ?? null;
  const hasMoreCandidates = imgIndex + 1 < candidates.length;
  const onImageError = useCallback(() => {
    if (hasMoreCandidates) setImgIndex((i) => i + 1);
  }, [hasMoreCandidates]);

  const spriteUrl = performer.sprite_url ? proxySpriteUrl(performer.sprite_url) : null;
  const grid = useMemo(() => getSpriteGrid(performer.sprite_url), [performer.sprite_url]);
  const { isHovered, hoverHandlers, viewportRef } = useHoverPreview({
    thumbnailUrl: performer.latest_thumbnail,
    previewUrl: null,
    spriteUrl,
  });

  const initial = performer.username.charAt(0).toUpperCase();
  const recCount = performer.recording_count ?? 0;
  const recency = formatRelativeRecency(performer.latest_timestamp);
  const genderLabel = formatGenderLabel(performer.gender);

  return (
    <Link
      href={`/performers/${performer.username}`}
      onMouseEnter={() => prefetchRoute("/performers")}
      onFocus={() => prefetchRoute("/performers")}
      className="group relative block w-[168px] sm:w-[192px] lg:w-[208px] shrink-0 snap-start rounded-2xl outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-background"
    >
      <div
        className="relative aspect-[3/4] w-full overflow-hidden rounded-2xl border border-transparent bg-card shadow-[0_1px_2px_rgba(0,0,0,0.28),0_8px_24px_-12px_rgba(0,0,0,0.55)] outline outline-1 -outline-offset-1 outline-black/10 dark:outline-white/10 transition-[transform,box-shadow,border-color] duration-200 ease-out motion-safe:group-hover:-translate-y-0.5 motion-safe:group-active:scale-[0.98] group-hover:border-white/15 group-hover:shadow-[0_4px_12px_rgba(0,0,0,0.35),0_16px_32px_-14px_rgba(0,0,0,0.65)]"
      >
        {imageUrl ? (
          <OptimizedImage
            src={imageUrl}
            alt={performer.username}
            fetchPriority={fetchPriority}
            width="thumb"
            className="h-full w-full object-cover object-top transition-transform duration-300 ease-out motion-safe:group-hover:scale-[1.04]"
            containerClassName="absolute inset-0 h-full w-full"
            fallback={<ImageUnavailable initials={initial} />}
            strictProxy={hasMoreCandidates}
            onError={onImageError}
          />
        ) : (
          <ImageUnavailable initials={initial} />
        )}

        {spriteUrl && (
          <>
            <div ref={viewportRef} className="absolute inset-0 z-20" {...hoverHandlers} />
            {isHovered && (
              <SpriteSlideshow
                spriteUrl={spriteUrl}
                cols={grid?.cols}
                rows={grid?.rows}
                className="absolute inset-0 z-30 h-full w-full object-cover"
              />
            )}
          </>
        )}

        {/* Top badges */}
        <div className="pointer-events-none absolute inset-x-2.5 top-2.5 z-40 flex items-start justify-between gap-2">
          <PlatformBadge username={performer.username} variant="pill" />
          {recency && (
            <span className="ml-auto inline-flex items-center rounded-full bg-black/60 px-2 py-0.5 text-[10px] font-medium text-white/95 backdrop-blur-md ring-1 ring-white/10 tabular-nums">
              {recency}
            </span>
          )}
        </div>

        {/* Bottom editorial scrim */}
        <div className="pointer-events-none absolute inset-x-0 bottom-0 z-40 bg-gradient-to-t from-black/90 via-black/50 to-transparent px-3 pb-3 pt-16">
          <p className="truncate text-[14px] font-semibold leading-snug text-white transition-colors duration-150 group-hover:text-white">
            {performer.username}
          </p>
          <div className="mt-1 flex items-center justify-between gap-2 text-[11px] font-medium text-white/75">
            <span className="tabular-nums">
              {recCount === 1 ? "1 video" : `${formatCompactCount(recCount)} videos`}
            </span>
            {genderLabel && <span className="text-white/60">{genderLabel}</span>}
          </div>
        </div>
      </div>
    </Link>
  );
});

export function RisingPerformersShelf({
  performers,
  loading,
  onSeeAllHref = "/performers",
}: RisingPerformersShelfProps) {
  const railRef = useRef<HTMLDivElement | null>(null);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);

  const updateScrollState = useCallback(() => {
    const el = railRef.current;
    if (!el) return;
    setCanScrollLeft(el.scrollLeft > 4);
    setCanScrollRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 4);
  }, []);

  useEffect(() => {
    updateScrollState();
    const el = railRef.current;
    if (!el) return;
    const ro = new ResizeObserver(updateScrollState);
    ro.observe(el);
    return () => ro.disconnect();
  }, [performers.length, loading, updateScrollState]);

  const scrollByAmount = useCallback((dir: -1 | 1) => {
    const el = railRef.current;
    if (!el) return;
    const step = Math.max(320, Math.round(el.clientWidth * 0.75));
    const prefersReduced =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    el.scrollBy({
      left: dir * step,
      behavior: prefersReduced ? "auto" : "smooth",
    });
  }, []);

  if (!loading && performers.length === 0) return null;

  return (
    <section
      aria-labelledby="rising-performers-heading"
      className="px-4 py-10 sm:px-6 sm:py-12"
    >
      <div className="container mx-auto">
        <div className="mb-5 flex items-end justify-between gap-4">
          <div className="flex items-start gap-3">
            <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary ring-1 ring-primary/20">
              <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
            </div>
            <div>
              <h2
                id="rising-performers-heading"
                className="text-lg font-semibold tracking-tight text-foreground sm:text-xl"
              >
                Rising &amp; Fresh Performers
              </h2>
              <p className="mt-0.5 text-xs text-muted-foreground sm:text-sm">
                Recently active creators with new uploads
              </p>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <div className="hidden items-center gap-1.5 sm:flex">
              <button
                type="button"
                aria-label="Scroll rising performers left"
                disabled={!canScrollLeft}
                onClick={() => scrollByAmount(-1)}
                className="flex h-8 w-8 items-center justify-center rounded-full border border-border/70 bg-card text-foreground transition-[transform,background-color,border-color,opacity] duration-150 ease-out hover:border-border hover:bg-secondary disabled:cursor-not-allowed disabled:opacity-35 enabled:active:scale-[0.96] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
              >
                <ChevronLeft className="h-4 w-4" aria-hidden="true" />
              </button>
              <button
                type="button"
                aria-label="Scroll rising performers right"
                disabled={!canScrollRight}
                onClick={() => scrollByAmount(1)}
                className="flex h-8 w-8 items-center justify-center rounded-full border border-border/70 bg-card text-foreground transition-[transform,background-color,border-color,opacity] duration-150 ease-out hover:border-border hover:bg-secondary disabled:cursor-not-allowed disabled:opacity-35 enabled:active:scale-[0.96] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
              >
                <ChevronRight className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
            <Link
              href={onSeeAllHref}
              className="inline-flex shrink-0 items-center gap-1 rounded-full px-3 py-1.5 text-xs font-medium text-muted-foreground transition-colors duration-150 hover:bg-secondary/80 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
            >
              See all
            </Link>
          </div>
        </div>

        <div className="relative">
          <div
            ref={railRef}
            onScroll={updateScrollState}
            style={{ overscrollBehaviorX: "contain" }}
            className="-mx-4 flex snap-x snap-mandatory gap-3.5 overflow-x-auto px-4 pb-2 pt-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden sm:-mx-1 sm:gap-4 sm:px-1"
          >
            {loading
              ? Array.from({ length: 8 }).map((_, i) => (
                  <div
                    key={i}
                    className="w-[168px] shrink-0 sm:w-[192px] lg:w-[208px]"
                  >
                    <Skeleton className="aspect-[3/4] w-full rounded-2xl" />
                  </div>
                ))
              : performers.map((perf, i) => (
                  <RisingPerformerCard
                    key={perf.username}
                    performer={perf}
                    fetchPriority={i < 3 ? "high" : "low"}
                  />
                ))}
          </div>

          {/* Subtle edge fade to hint horizontal scrollability when more cards exist */}
          {!loading && canScrollRight && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-y-0 right-0 hidden w-16 bg-gradient-to-l from-background to-transparent sm:block"
            />
          )}
        </div>
      </div>
    </section>
  );
}
