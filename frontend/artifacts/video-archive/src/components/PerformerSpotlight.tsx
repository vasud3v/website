import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "wouter";
import { CaretLeft, CaretRight, Eye, CalendarBlank, Play, FilmStrip, SpeakerHigh, SpeakerSlash } from "@phosphor-icons/react";
import { SpriteSlideshow } from "@/components/SpriteSlideshow";
import { buildPreviewFallbacks, buildSpriteFallbacks, buildThumbnailFallbacks } from "@/lib/mirrors";
import { proxyUrl } from "@/lib/proxy-url";
import { formatDuration } from "@/lib/formatters";
import { cn } from "@/lib/utils";
import type { PerformerClip } from "@/lib/clips";

export interface SpotlightRecording {
  id: string;
  username: string;
  thumbnail_url?: string | null;
  thumbnail_mirrors?: Record<string, string> | null;
  preview_url?: string | null;
  preview_mirrors?: Record<string, string> | null;
  sprite_url?: string | null;
  sprite_mirrors?: Record<string, string> | null;
  resolution?: string | null;
  duration?: number | null;
  viewers?: number | null;
  timestamp?: string | null;
}

export interface PerformerHighlightRow {
  performer_key: string;
  performer_username: string;
  recording_id?: string | null;
  start_sec: number;
  duration_sec: number;
  score: number;
  reason?: string | null;
  clip_url: string;
  clip_mirrors?: Record<string, string> | null;
  thumb_url?: string | null;
  updated_at?: string | null;
}

interface PerformerSpotlightProps {
  recordings: SpotlightRecording[];
  username: string;
  highlight?: PerformerHighlightRow | null;
  /** Ready clips from public.clips; used as spotlight fallback when the legacy performer_highlights pointer is absent. */
  clips?: PerformerClip[];
  className?: string;
}

const HIGHLIGHT_HOST_ORDER = ["MewPocket", "Catbox", "AnonDrop", "FileDitch"] as const;

function buildHighlightMirrors(h: PerformerHighlightRow | null | undefined): string[] {
  if (!h) return [];
  const out: string[] = [];
  const add = (u: string | null | undefined) => {
    const t = u?.trim();
    if (t && !out.includes(t)) out.push(t);
  };
  add(h.clip_url);
  if (h.clip_mirrors) {
    for (const host of HIGHLIGHT_HOST_ORDER) add(h.clip_mirrors[host]);
    for (const v of Object.values(h.clip_mirrors)) add(v);
  }
  return out;
}

function isSaveDataEnabled(): boolean {
  try {
    const conn = (navigator as unknown as { connection?: { saveData?: boolean } }).connection;
    return Boolean(conn?.saveData);
  } catch {
    return false;
  }
}

const ROTATE_MS = 12000;
const SPRITE_FRAME_MS = 2200;

function isAnimatedImageUrl(url: string): boolean {
  return /\.(webp|gif)(\?|#|$)/i.test(url);
}

function isVideoPreviewUrl(url: string): boolean {
  return /\.(mp4|webm|m4v)(\?|#|$)/i.test(url);
}

/**
 * Recu.me-style rotating Highlights card for PerformerProfile.
 * Uses the exact same hover preview sprites (<SpriteSlideshow>), animated
 * preview images (WebP/GIF), and MP4 previews that VideoCard already uses —
 * with mirror fallback chains and zero extra clipping pipeline.
 */
export function PerformerSpotlight({ recordings, username, highlight: highlightProp, clips, className }: PerformerSpotlightProps) {
  // Keep the legacy performer_highlights pointer authoritative, but fall back
  // to the best ready clip from public.clips so multi-clip-only performers
  // still get a real spotlight video.
  const highlight = useMemo<PerformerHighlightRow | null>(() => {
    if (highlightProp?.clip_url) return highlightProp;
    if (!clips || clips.length === 0) return highlightProp ?? null;
    const best =
      clips.find((c) => c.kind === "auto_highlight" && c.clip_url) ??
      clips.find((c) => c.kind === "auto_moment" && c.clip_url) ??
      clips.find((c) => c.clip_url);
    if (!best?.clip_url) return highlightProp ?? null;
    return {
      performer_key: best.performer_key,
      performer_username: best.performer_username || username,
      recording_id: best.recording_id ?? null,
      start_sec: best.start_sec,
      duration_sec: best.duration_sec,
      score: best.score ?? 0,
      reason: best.reason ?? null,
      clip_url: best.clip_url,
      clip_mirrors: best.clip_mirrors ?? null,
      thumb_url: best.thumb_url ?? null,
      updated_at: best.updated_at ?? best.created_at ?? null,
    };
  }, [highlightProp, clips, username]);
  const highlightUrls = useMemo(() => buildHighlightMirrors(highlight), [highlight]);
  const [hlIdx, setHlIdx] = useState(0);
  const [hlMuted, setHlMuted] = useState(true);
  const [hlPlaying, setHlPlaying] = useState(false);
  const [hlInView, setHlInView] = useState(true);
  const hlContainerRef = useRef<HTMLDivElement>(null);
  const saveData = useMemo(() => isSaveDataEnabled(), []);

  useEffect(() => {
    setHlIdx(0);
    setHlMuted(true);
    setHlPlaying(false);
  }, [highlight?.clip_url, username]);

  // Lazy-load and play the highlight MP4 only when near the viewport.
  useEffect(() => {
    const el = hlContainerRef.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      setHlInView(true);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        setHlInView(entries.some((e) => e.isIntersecting));
      },
      { rootMargin: "200px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [highlight?.clip_url, username]);

  const activeHighlightUrl =
    highlight && highlightUrls.length > 0 && hlIdx < highlightUrls.length && !saveData
      ? highlightUrls[hlIdx]
      : null;

  const items = useMemo(() => {
    const withMedia = recordings.filter(
      (r) => Boolean(r.sprite_url || r.preview_url || r.thumbnail_url),
    );
    // Animated WebP frame speed is baked into the file (15fps, too fast for a
    // calm hero spotlight) and cannot be slowed by CSS/JS in <img>. Prefer
    // real MP4/WebM videos (playable at 0.6x) or SpriteSlideshow (exact 2.2s/frame
    // pacing + real MM:SS timestamps for "Catch this moment"), then WebP/thumb.
    const ranked = [
      ...withMedia.filter((r) => r.preview_url && isVideoPreviewUrl(r.preview_url)),
      ...withMedia.filter((r) => Boolean(r.sprite_url)),
      ...withMedia.filter((r) => r.preview_url && isAnimatedImageUrl(r.preview_url)),
      ...withMedia.filter((r) => !r.preview_url && !r.sprite_url),
    ];
    return ranked.slice(0, 12);
  }, [recordings]);

  const [idx, setIdx] = useState(0);
  const [hovered, setHovered] = useState(false);
  const [spriteIdx, setSpriteIdx] = useState(0);
  const [previewIdx, setPreviewIdx] = useState(0);
  const [thumbIdx, setThumbIdx] = useState(0);
  const [spriteFrame, setSpriteFrame] = useState(0);
  const [spriteLoaded, setSpriteLoaded] = useState(false);

  // Reset on performer change.
  useEffect(() => {
    setIdx(0);
    setSpriteIdx(0);
    setPreviewIdx(0);
    setThumbIdx(0);
    setSpriteFrame(0);
    setSpriteLoaded(false);
  }, [username]);

  const safeIdx = items.length > 0 ? idx % items.length : 0;
  const active = items[safeIdx];

  // Reset fallback indices when rotating to a new recording.
  useEffect(() => {
    setSpriteIdx(0);
    setPreviewIdx(0);
    setThumbIdx(0);
    setSpriteFrame(0);
    setSpriteLoaded(false);
  }, [active?.id]);

  // Auto-rotate through highlights (paused while hovering).
  useEffect(() => {
    if (items.length <= 1 || hovered) return;
    const timer = window.setInterval(() => {
      setIdx((prev) => (prev + 1) % items.length);
    }, ROTATE_MS);
    return () => window.clearInterval(timer);
  }, [items.length, hovered]);

  const spriteFallbacks = useMemo(
    () => (active ? buildSpriteFallbacks(active as never) : []),
    [active],
  );
  const previewFallbacks = useMemo(
    () => (active ? buildPreviewFallbacks(active as never) : []),
    [active],
  );
  const thumbFallbacks = useMemo(
    () => (active ? buildThumbnailFallbacks(active as never) : []),
    [active],
  );

  const rawSprite = spriteFallbacks[spriteIdx] ?? null;
  const rawPreview = previewFallbacks[previewIdx] ?? null;
  const rawThumb = thumbFallbacks[thumbIdx] ?? null;

  const spriteSrc = rawSprite ? proxyUrl(rawSprite) : null;
  const previewSrc = rawPreview ? proxyUrl(rawPreview) : null;
  const thumbSrc = rawThumb ? proxyUrl(rawThumb) : null;

  const usePreviewVideo = Boolean(rawPreview && previewSrc && isVideoPreviewUrl(rawPreview));
  const useSprite = Boolean(!usePreviewVideo && spriteSrc);
  const usePreviewAnim = Boolean(!usePreviewVideo && !useSprite && rawPreview && previewSrc && isAnimatedImageUrl(rawPreview));

  // Track approximate sprite frame index in sync with SpriteSlideshow so the
  // "Catch this moment in the video" button links to the exact timestamp.
  useEffect(() => {
    if (!useSprite || !spriteLoaded) return;
    setSpriteFrame(0);
    const timer = window.setInterval(() => {
      setSpriteFrame((f) => (f + 1) % 16);
    }, SPRITE_FRAME_MS);
    return () => window.clearInterval(timer);
  }, [useSprite, spriteLoaded, active?.id]);

  if (activeHighlightUrl && highlight) {
    const hlPoster = highlight.thumb_url ? proxyUrl(highlight.thumb_url) : null;
    const hlDate = (() => {
      if (!highlight.updated_at) return null;
      const d = new Date(highlight.updated_at);
      if (Number.isNaN(d.getTime())) return null;
      const pad = (n: number) => String(n).padStart(2, "0");
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    })();
    const hlHref = highlight.recording_id
      ? `/video/${encodeURIComponent(highlight.recording_id)}${highlight.start_sec > 0 ? `?t=${highlight.start_sec}` : ""}`
      : "#";
    return (
      <div ref={hlContainerRef} className={cn("w-full max-w-[460px] shrink-0 space-y-2", className)}>
        <div className="group relative block w-full aspect-video rounded-xl overflow-hidden bg-black ring-1 ring-white/10 shadow-xl">
          {hlPoster && (
            <img
              src={hlPoster}
              alt={`${highlight.performer_username} highlight`}
              referrerPolicy="no-referrer"
              className="absolute inset-0 w-full h-full object-cover"
            />
          )}
          {hlInView && (
            <video
              key={activeHighlightUrl}
              src={activeHighlightUrl}
              poster={hlPoster ?? undefined}
              autoPlay
              muted={hlMuted}
              loop
              playsInline
              preload="metadata"
              onPlaying={() => setHlPlaying(true)}
              onError={() => {
                setHlPlaying(false);
                setHlIdx((prev) => prev + 1);
              }}
              className={cn(
                "relative w-full h-full object-cover transition-opacity duration-300",
                hlPlaying ? "opacity-100" : "opacity-0",
              )}
            />
          )}
          <button
            type="button"
            onClick={() => setHlMuted((m) => !m)}
            aria-label={hlMuted ? "Unmute highlight" : "Mute highlight"}
            className="absolute top-2 right-2 z-10 w-7 h-7 rounded-full bg-black/65 hover:bg-black/85 text-white flex items-center justify-center backdrop-blur-sm border border-white/10 transition-colors cursor-pointer"
          >
            {hlMuted ? <SpeakerSlash size={13} weight="fill" /> : <SpeakerHigh size={13} weight="fill" />}
          </button>
          <div className="absolute bottom-2 right-2 z-10 inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-black/75 backdrop-blur-sm border border-white/10 text-[11px] font-semibold text-white tabular-nums">
            <Play size={10} weight="fill" />
            <span>{formatDuration(highlight.duration_sec || 15)}</span>
          </div>
        </div>
        <div className="flex items-center justify-between gap-2 px-0.5 flex-wrap">
          <div className="min-w-0 flex items-center gap-2 text-xs">
            <span className="font-bold text-amber-400">Highlights</span>
            {hlDate && (
              <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground tabular-nums">
                <CalendarBlank size={12} weight="regular" className="opacity-70" />
                {hlDate}
              </span>
            )}
          </div>
          {highlight.recording_id && (
            <Link
              href={hlHref}
              className="inline-flex items-center gap-1.5 h-7 px-3 rounded-md border border-amber-400/50 text-amber-300 hover:bg-amber-400/10 hover:border-amber-400 text-[11px] font-semibold transition-colors whitespace-nowrap shrink-0"
            >
              Watch highlighted moment ({formatDuration(highlight.start_sec)})
            </Link>
          )}
        </div>
      </div>
    );
  }

  if (!active) return null;

  const dateLabel = (() => {
    if (!active.timestamp) return null;
    const d = new Date(active.timestamp);
    if (Number.isNaN(d.getTime())) return null;
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  })();

  const momentSec =
    useSprite && active.duration && active.duration > 0
      ? Math.max(0, Math.min(Math.floor(active.duration) - 1, Math.floor(((spriteFrame + 0.5) / 16) * active.duration)))
      : 0;
  const watchHref = `/video/${encodeURIComponent(active.id)}${momentSec > 0 ? `?t=${momentSec}` : ""}`;
  const ctaLabel = momentSec > 0
    ? `Watch highlighted moment (${formatDuration(momentSec)})`
    : "Watch highlighted moment";

  const resBadge = active.resolution
    ? active.resolution.includes("1080") || active.resolution.includes("720")
      ? "HD"
      : active.resolution
    : null;

  const goPrev = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIdx((prev) => (prev - 1 + items.length) % items.length);
  };

  const goNext = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIdx((prev) => (prev + 1) % items.length);
  };

  return (
    <div
      className={cn("w-full max-w-[460px] shrink-0 space-y-2", className)}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <Link
        href={watchHref}
        className="group relative block w-full aspect-video rounded-xl overflow-hidden bg-black ring-1 ring-white/10 shadow-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
      >
        {/* Base poster thumbnail (prevents black flash while sprite/preview loads) */}
        {thumbSrc ? (
          <img
            src={thumbSrc}
            alt={active.username}
            referrerPolicy="no-referrer"
            onError={() => {
              if (thumbIdx + 1 < thumbFallbacks.length) setThumbIdx((i) => i + 1);
            }}
            className="absolute inset-0 w-full h-full object-cover object-top"
          />
        ) : (
          <div className="absolute inset-0 flex items-center justify-center bg-secondary">
            <FilmStrip size={32} weight="duotone" className="text-muted-foreground/30" />
          </div>
        )}

        {/* 1. Real MP4/WebM preview video (slowed to 0.6x for calm viewing) */}
        {usePreviewVideo && previewSrc && (
          <video
            key={previewSrc}
            src={previewSrc}
            poster={thumbSrc ?? undefined}
            autoPlay
            muted
            loop
            playsInline
            preload="auto"
            onLoadedMetadata={(e) => {
              try { e.currentTarget.playbackRate = 0.6; } catch { /* ignore */ }
            }}
            onError={() => {
              if (previewIdx + 1 < previewFallbacks.length) setPreviewIdx((i) => i + 1);
              else setPreviewIdx(previewFallbacks.length);
            }}
            className="absolute inset-0 w-full h-full object-cover"
          />
        )}

        {/* 2. Animated WebP / GIF preview (same format VideoCard uses) */}
        {usePreviewAnim && previewSrc && (
          <img
            key={previewSrc}
            src={previewSrc}
            alt={`${active.username} highlight`}
            referrerPolicy="no-referrer"
            onError={() => {
              if (previewIdx + 1 < previewFallbacks.length) setPreviewIdx((i) => i + 1);
              else setPreviewIdx(previewFallbacks.length);
            }}
            className="absolute inset-0 w-full h-full object-cover"
          />
        )}

        {/* 3. Hover preview SpriteSlideshow (auto-detects cols/rows + wsrv fallback) */}
        {useSprite && spriteSrc && (
          <SpriteSlideshow
            key={spriteSrc}
            spriteUrl={spriteSrc}
            frameMs={SPRITE_FRAME_MS}
            active={true}
            className="absolute inset-0 w-full h-full"
            onLoaded={() => setSpriteLoaded(true)}
            onError={() => {
              setSpriteLoaded(false);
              if (spriteIdx + 1 < spriteFallbacks.length) setSpriteIdx((i) => i + 1);
              else setSpriteIdx(spriteFallbacks.length);
            }}
          />
        )}

        {/* Top-left subtle counter when rotating */}
        {items.length > 1 && (
          <div className="absolute top-2 left-2 z-10 px-2 py-0.5 rounded-md bg-black/65 backdrop-blur-sm border border-white/10 text-[10px] font-medium text-white/85 tabular-nums">
            {safeIdx + 1} / {items.length}
          </div>
        )}

        {/* Prev / Next arrows on hover */}
        {items.length > 1 && (
          <>
            <button
              type="button"
              onClick={goPrev}
              aria-label="Previous highlight"
              className="absolute left-2 top-1/2 -translate-y-1/2 z-10 w-7 h-7 rounded-full bg-black/65 hover:bg-black/85 text-white flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity cursor-pointer"
            >
              <CaretLeft size={14} weight="bold" />
            </button>
            <button
              type="button"
              onClick={goNext}
              aria-label="Next highlight"
              className="absolute right-2 top-1/2 -translate-y-1/2 z-10 w-7 h-7 rounded-full bg-black/65 hover:bg-black/85 text-white flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity cursor-pointer"
            >
              <CaretRight size={14} weight="bold" />
            </button>
          </>
        )}

        {/* Bottom-right Play / live moment timestamp / HD duration badge */}
        <div className="absolute bottom-2 right-2 z-10 inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-black/75 backdrop-blur-sm border border-white/10 text-[11px] font-semibold text-white tabular-nums">
          <Play size={10} weight="fill" />
          {momentSec > 0 ? (
            <span>{formatDuration(momentSec)}</span>
          ) : (
            <>
              {resBadge && <span>{resBadge}</span>}
              {active.duration != null && active.duration > 0 && (
                <span>{formatDuration(active.duration)}</span>
              )}
            </>
          )}
        </div>
      </Link>

      {/* Recu.me-style Highlights bar + "Catch this moment in the video" CTA */}
      <div className="flex items-center justify-between gap-2 px-0.5 flex-wrap">
        <div className="min-w-0 flex items-center gap-2 text-xs">
          <span className="font-bold text-amber-400">Highlights</span>
          {dateLabel && (
            <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground tabular-nums">
              <CalendarBlank size={12} weight="regular" className="opacity-70" />
              {dateLabel}
            </span>
          )}
          {active.viewers != null && active.viewers > 0 && (
            <span className="hidden sm:inline-flex items-center gap-1 text-[11px] text-muted-foreground tabular-nums">
              <Eye size={12} weight="regular" className="opacity-60" />
              {active.viewers.toLocaleString()}
            </span>
          )}
        </div>

        <Link
          href={watchHref}
          className="inline-flex items-center gap-1.5 h-7 px-3 rounded-md border border-amber-400/50 text-amber-300 hover:bg-amber-400/10 hover:border-amber-400 text-[11px] font-semibold transition-colors whitespace-nowrap shrink-0"
        >
          {ctaLabel}
        </Link>
      </div>

      {/* Dot indicators when rotating multiple highlights */}
      {items.length > 1 && (
        <div className="flex items-center justify-center gap-1 pt-0.5" role="tablist" aria-label="Highlight slides">
          {items.map((item, i) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={i === safeIdx}
              aria-label={`Highlight ${i + 1}`}
              onClick={() => setIdx(i)}
              className={cn(
                "h-1.5 rounded-full transition-all cursor-pointer",
                i === safeIdx ? "w-4 bg-amber-400" : "w-1.5 bg-muted-foreground/35 hover:bg-muted-foreground/60",
              )}
            />
          ))}
        </div>
      )}
    </div>
  );
}
