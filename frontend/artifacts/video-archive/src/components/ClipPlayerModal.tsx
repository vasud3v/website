import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "wouter";
import {
  ArrowSquareOut,
  Eye,
  FilmStrip,
  Heart,
  LinkSimple,
  SpeakerHigh,
  SpeakerSlash,
  WarningCircle,
  X,
} from "@phosphor-icons/react";
import {
  buildClipMirrors,
  clipKindLabel,
  formatClipViews,
  trackClipFeedback,
  trackClipView,
  type PerformerClip,
} from "@/lib/clips";
import { proxyUrl } from "@/lib/proxy-url";
import { formatDuration } from "@/lib/formatters";
import { copyText } from "@/lib/clipboard";
import { toast } from "@/hooks/use-toast";
import { useAuth } from "@/contexts/AuthContext";
import { userApi } from "@/lib/user-api";
import { cn } from "@/lib/utils";

interface ClipPlayerModalProps {
  clip: PerformerClip | null;
  onClose: () => void;
  onReport: (clip: PerformerClip) => void;
  onViewCount?: (clipId: string, count: number) => void;
  onLikeChange?: (clipId: string, liked: boolean, count: number) => void;
}

interface WatchFeedbackState {
  clipId: string | null;
  lastTime: number;
  maxPosMs: number;
  accumulatedMs: number;
  durationMs: number;
}

/** Flush max/accumulated watch time once per clip open. */
function flushWatchFeedback(state: WatchFeedbackState): void {
  const clipId = state.clipId;
  if (!clipId) return;
  const durationMs = Math.max(1, Math.round(state.durationMs));
  const watchedMs = Math.min(durationMs, Math.round(Math.max(state.maxPosMs, state.accumulatedMs)));
  if (watchedMs < 1000) return;
  trackClipFeedback(clipId, {
    watched_ms: watchedMs,
    duration_ms: durationMs,
    completion_pct: Math.round(Math.min(1, watchedMs / durationMs) * 1000) / 1000,
    placement: "modal",
    event_type: watchedMs / durationMs >= 0.9 ? "complete" : "watch",
  });
}

/**
 * Shared accessible clip player used on performer galleries and the global
 * /clips page. Handles mirror fallback, mute, in-session view counting,
 * direct-link sharing, reporting, likes, and deep links to the source recording.
 */
export function ClipPlayerModal({
  clip,
  onClose,
  onReport,
  onViewCount,
  onLikeChange,
}: ClipPlayerModalProps) {
  const { user } = useAuth();
  const [mirrorIdx, setMirrorIdx] = useState(0);
  const [muted, setMuted] = useState(false);
  const [viewCount, setViewCount] = useState(clip?.view_count ?? 0);
  const [liked, setLiked] = useState(Boolean(clip?.liked_by_me));
  const [likeCount, setLikeCount] = useState(clip?.like_count ?? 0);
  const [likePending, setLikePending] = useState(false);
  const closeRef = useRef<HTMLButtonElement>(null);
  const activeClipIdRef = useRef<string | null>(clip?.id ?? null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onLikeChangeRef = useRef(onLikeChange);
  onLikeChangeRef.current = onLikeChange;
  const feedbackRef = useRef<WatchFeedbackState>({
    clipId: null,
    lastTime: 0,
    maxPosMs: 0,
    accumulatedMs: 0,
    durationMs: 0,
  });

  const activeUrls = useMemo(() => buildClipMirrors(clip), [clip]);
  const activeUrl = clip ? activeUrls[mirrorIdx] ?? null : null;

  useEffect(() => {
    const clipId = clip?.id ?? null;
    const durationMs = Math.max(0, Math.round((clip?.duration_sec ?? 0) * 1000));
    feedbackRef.current = {
      clipId,
      lastTime: 0,
      maxPosMs: 0,
      accumulatedMs: 0,
      durationMs,
    };
    activeClipIdRef.current = clipId;
    setMirrorIdx(0);
    setMuted(false);
    setViewCount(clip?.view_count ?? 0);
    setLiked(Boolean(clip?.liked_by_me));
    setLikeCount(clip?.like_count ?? 0);
    setLikePending(false);
    return () => {
      flushWatchFeedback(feedbackRef.current);
    };
  }, [clip?.id]);

  // On pages that don't pre-annotate liked_by_me (performer gallery), fetch
  // the signed-in user's like state when the player opens.
  useEffect(() => {
    if (!clip || !user || typeof clip.liked_by_me === "boolean") return;
    const clipId = clip.id;
    let cancelled = false;
    void userApi
      .getClipLike(clipId)
      .then((state) => {
        if (cancelled || activeClipIdRef.current !== clipId) return;
        setLiked(state.liked);
        setLikeCount(state.like_count);
        onLikeChangeRef.current?.(clipId, state.liked, state.like_count);
      })
      .catch(() => {
        // Likes are supplementary; keep the card's count on failure.
      });
    return () => {
      cancelled = true;
    };
  }, [clip?.id, user?.id]);

  useEffect(() => {
    if (!clip) return;
    void trackClipView(clip.id).then((count) => {
      if (count == null || activeClipIdRef.current !== clip.id) return;
      setViewCount(count);
      onViewCount?.(clip.id, count);
    });
    // Intentionally keyed by clip id only: view tracking runs once per open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clip?.id]);

  useEffect(() => {
    if (!clip) return;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onCloseRef.current();
    };
    window.addEventListener("keydown", onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    closeRef.current?.focus();
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = prevOverflow;
      previousFocus?.focus?.();
    };
  }, [clip?.id]);

  if (!clip) return null;

  const handleShare = async () => {
    const origin = typeof window !== "undefined" ? window.location.origin : "";
    const url = `${origin}/clips?clip=${encodeURIComponent(clip.id)}`;
    const ok = await copyText(url);
    toast(
      ok
        ? { title: "Clip link copied", description: "Share this direct link to the clip." }
        : { title: "Could not copy link", description: "Copy the URL from your browser instead." },
    );
  };

  const handleLike = async () => {
    if (!user) {
      toast({
        title: "Sign in to like clips",
        description: "Save your favorite clips and help the best ones rise.",
      });
      return;
    }
    if (likePending) return;
    const clipId = clip.id;
    setLikePending(true);
    try {
      const result =
        liked ? await userApi.unlikeClip(clipId) : await userApi.likeClip(clipId);
      if (activeClipIdRef.current !== clipId) return;
      setLiked(result.liked);
      setLikeCount(result.like_count);
      onLikeChangeRef.current?.(clipId, result.liked, result.like_count);
    } catch (err) {
      if (activeClipIdRef.current !== clipId) return;
      toast({
        title: liked ? "Could not remove like" : "Could not like clip",
        description: err instanceof Error ? err.message : "Please try again in a moment.",
        variant: "destructive",
      });
    } finally {
      if (activeClipIdRef.current === clipId) setLikePending(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 backdrop-blur-sm p-4 sm:p-8"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`${clip.performer_username || "Performer"} clip player`}
        className="relative w-full max-w-3xl"
        onClick={(event) => event.stopPropagation()}
      >
        <button
          ref={closeRef}
          type="button"
          onClick={onClose}
          aria-label="Close clip player"
          className="absolute -top-10 right-0 w-8 h-8 rounded-full bg-white/10 hover:bg-white/20 text-white flex items-center justify-center transition-colors cursor-pointer"
        >
          <X size={15} weight="bold" />
        </button>

        <div className="relative aspect-video rounded-xl overflow-hidden bg-black ring-1 ring-white/15 shadow-2xl">
          {activeUrl ? (
            <video
              key={activeUrl}
              src={activeUrl}
              poster={clip.thumb_url ? proxyUrl(clip.thumb_url) ?? undefined : undefined}
              autoPlay
              loop
              playsInline
              muted={muted}
              controls
              preload="metadata"
              onLoadedMetadata={(event) => {
                const d = event.currentTarget.duration;
                if (Number.isFinite(d) && d > 0) {
                  feedbackRef.current.durationMs = Math.round(d * 1000);
                }
              }}
              onTimeUpdate={(event) => {
                const state = feedbackRef.current;
                if (!state.clipId) return;
                const t = event.currentTarget.currentTime;
                if (!Number.isFinite(t) || t < 0) return;
                const posMs = t * 1000;
                if (t < state.lastTime - 0.5) {
                  // Loop wrap or seek backwards: reset the contiguous tracker
                  // but keep the furthest position reached.
                  state.lastTime = t;
                  if (posMs > state.maxPosMs) state.maxPosMs = posMs;
                  return;
                }
                const deltaMs = (t - state.lastTime) * 1000;
                // Ignore forward seeks (large jumps) when accumulating watch time.
                if (deltaMs > 0 && deltaMs <= 1500) state.accumulatedMs += deltaMs;
                state.lastTime = t;
                if (posMs > state.maxPosMs) state.maxPosMs = posMs;
              }}
              onError={() => setMirrorIdx((index) => index + 1)}
              className="w-full h-full object-contain"
            />
          ) : (
            <div className="w-full h-full flex flex-col items-center justify-center gap-2 text-muted-foreground/60">
              <FilmStrip size={30} weight="duotone" />
              <span className="text-xs">Clip playback unavailable</span>
            </div>
          )}

          <button
            type="button"
            onClick={() => setMuted((value) => !value)}
            aria-label={muted ? "Unmute clip" : "Mute clip"}
            className="absolute top-2 right-2 z-10 w-8 h-8 rounded-full bg-black/65 hover:bg-black/85 text-white flex items-center justify-center backdrop-blur-sm border border-white/10 transition-colors cursor-pointer"
          >
            {muted ? <SpeakerSlash size={14} weight="fill" /> : <SpeakerHigh size={14} weight="fill" />}
          </button>
        </div>

        <div className="mt-3 flex items-center justify-between gap-3 flex-wrap">
          <div className="min-w-0 flex items-center gap-2 flex-wrap text-xs">
            <span className="px-1.5 py-0.5 rounded bg-amber-400/15 border border-amber-400/40 text-amber-300 text-[10px] font-semibold">
              {clipKindLabel(clip)}
            </span>
            <span className="text-muted-foreground/70 tabular-nums">
              {formatDuration(Math.round(clip.duration_sec))}
            </span>
            {clip.start_sec > 0 && (
              <span className="text-muted-foreground/50 tabular-nums">
                from {formatDuration(Math.floor(clip.start_sec))}
              </span>
            )}
            <span
              className="inline-flex items-center gap-1 text-muted-foreground/70 tabular-nums"
              title={`${viewCount.toLocaleString()} views`}
            >
              <Eye size={13} weight="regular" />
              {formatClipViews(viewCount)}
            </span>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              onClick={() => void handleLike()}
              disabled={likePending}
              aria-pressed={liked}
              aria-label={`${liked ? "Unlike clip" : "Like clip"} (${likeCount.toLocaleString()} likes)`}
              title={`${likeCount.toLocaleString()} likes${user ? "" : " — sign in to like"}`}
              className={cn(
                "inline-flex items-center gap-1.5 h-7 px-2.5 rounded-md border text-[11px] font-medium transition-colors cursor-pointer whitespace-nowrap disabled:opacity-60",
                liked
                  ? "border-rose-400/60 bg-rose-400/15 text-rose-300 hover:bg-rose-400/20"
                  : "border-white/15 text-white/65 hover:text-white hover:border-white/30",
              )}
            >
              <Heart size={12} weight={liked ? "fill" : "regular"} />
              {formatClipViews(likeCount)}
            </button>
            <button
              type="button"
              onClick={() => void handleShare()}
              className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-md border border-white/15 text-white/65 hover:text-white hover:border-white/30 text-[11px] font-medium transition-colors cursor-pointer whitespace-nowrap"
            >
              <LinkSimple size={12} weight="regular" />
              Share
            </button>
            <button
              type="button"
              onClick={() => onReport(clip)}
              className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-md border border-white/15 text-white/65 hover:text-white hover:border-white/30 text-[11px] font-medium transition-colors cursor-pointer whitespace-nowrap"
            >
              <WarningCircle size={12} weight="regular" />
              Report
            </button>
            {clip.recording_id && (
              <Link
                href={`/video/${encodeURIComponent(clip.recording_id)}${
                  clip.start_sec > 0 ? `?t=${Math.floor(clip.start_sec)}` : ""
                }`}
                onClick={onClose}
                className="inline-flex items-center gap-1.5 h-7 px-3 rounded-md border border-amber-400/50 text-amber-300 hover:bg-amber-400/10 hover:border-amber-400 text-[11px] font-semibold transition-colors whitespace-nowrap"
              >
                <ArrowSquareOut size={12} weight="bold" />
                Watch full recording
              </Link>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
