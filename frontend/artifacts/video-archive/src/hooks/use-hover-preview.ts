import { useRef, useState, useCallback, useEffect, useMemo } from "react";
import {
  isVideoUrl,
  isVideoCandidate,
  isAnimatedImageUrl,
  preloadPreviewMedia,
} from "@/lib/preload-preview";
import { preloadImage, isReachablePreviewUrl, isCatboxAnimatedPreviewUrl } from "@/lib/preload-sprite";
import { isConnectionConstrained } from "@/lib/connection";
import { dlog, debugEnabled } from "@/lib/debug";

/**
 * Preview URLs reach this hook already routed through the media proxy
 * (`/api/media?url=<encoded>`), which would defeat extension-based type
 * detection. Unwrap the real upstream URL when present so detection stays
 * correct even if the upstream URL carries its own query string.
 */
function getInspectUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url, window.location.origin);
    if (parsed.pathname.startsWith("/api/media")) {
      const inner = parsed.searchParams.get("url");
      if (inner) return inner;
    }
    // wsrv.nl re-encodes media under its own origin (`/?url=<encoded>`).
    // Unwrap so extension-based type detection still works.
    if (parsed.hostname.endsWith("wsrv.nl")) {
      const inner = parsed.searchParams.get("url");
      if (inner) return inner;
    }
  } catch {
    // Not parseable — fall through to the raw string.
  }
  return url;
}

interface UseHoverPreviewOptions {
  thumbnailUrl: string | null | undefined;
  previewUrl: string | null | undefined;
  /** Sprite sheet URL — preloaded so the frame-by-frame fallback is instant */
  spriteUrl?: string | null;
  enabled?: boolean;
}

interface UseHoverPreviewReturn {
  isHovered: boolean;
  showVideo: boolean;
  showAnimatedImage: boolean;
  videoUrl: string | null;
  animatedImageUrl: string | null;
  preloadVideoUrl: string | null;
  hoverHandlers: {
    onMouseEnter: React.MouseEventHandler;
    onMouseLeave: React.MouseEventHandler;
    onFocus: React.FocusEventHandler;
    onBlur: React.FocusEventHandler;
  };
  viewportRef: React.RefObject<HTMLDivElement | null>;
}

export function useHoverPreview({
  thumbnailUrl,
  previewUrl,
  spriteUrl,
  enabled = true,
}: UseHoverPreviewOptions): UseHoverPreviewReturn {
  if (debugEnabled()) {
    dlog("hoverpreview", "init", { thumbnailUrl, previewUrl, spriteUrl, enabled });
  }
  const [isHovered, setIsHovered] = useState(false);
  const enterTimer = useRef<number | null>(null);
  const viewportElementRef = useRef<HTMLDivElement | null>(null);
  const intentDelay = 90;

  // The URL used for type detection (unwrapped from the proxy), while loading
  // still uses the proxied `previewUrl`.
  const inspectUrl = getInspectUrl(previewUrl);

  // Sprite sheets are only ever shown on hover, so they are now warmed by
  // actual pointer intent (below) instead of by an IntersectionObserver that
  // fired `preloadImage(spriteUrl, { immediate: true })` for every card
  // within 400px of the viewport. Those sheets are full-size originals
  // (~180-435 KB each, the media proxy does not resize them) and a home page
  // holds 12+ cards, so the observer pulled ~3 MB of speculative sprite bytes
  // on first paint and starved the visible grid for 5-10 s. Pointer-intent
  // warming costs nothing until a real hover, and the edge cache still makes
  // the very first hover fast for repeat visitors.
  const warmSprite = useCallback(() => {
    if (spriteUrl && isReachablePreviewUrl(spriteUrl)) {
      preloadImage(spriteUrl, { immediate: true });
    }
  }, [spriteUrl]);

  const onMouseEnter = useCallback(() => {
    if (debugEnabled()) dlog("hoverpreview", "onMouseEnter", { enabled, intentDelay });
    if (!enabled) return;
    // Avoid dual-downloading both a sprite sheet (~300 KB) and an animated
    // preview (~440 KB+) on every hover. When a sprite exists, warm only the
    // sprite; fall back to warming the preview only when no sprite is present.
    if (spriteUrl) {
      warmSprite();
    } else if (previewUrl && (isReachablePreviewUrl(previewUrl) || isCatboxAnimatedPreviewUrl(previewUrl))) {
      preloadPreviewMedia(previewUrl, true);
    }
    if (enterTimer.current) window.clearTimeout(enterTimer.current);
    enterTimer.current = window.setTimeout(() => {
      if (debugEnabled()) dlog("hoverpreview", "hover timeout -> setIsHovered(true)");
      setIsHovered(true);
    }, intentDelay);
  }, [enabled, intentDelay, previewUrl, spriteUrl, warmSprite]);

  const onMouseLeave = useCallback(() => {
    if (debugEnabled()) dlog("hoverpreview", "onMouseLeave");
    if (enterTimer.current) {
      window.clearTimeout(enterTimer.current);
      enterTimer.current = null;
    }
    setIsHovered(false);
  }, []);

  const onFocus = useCallback(() => {
    if (debugEnabled()) dlog("hoverpreview", "onFocus");
    if (!enabled) return;
    warmSprite();
    setIsHovered(true);
  }, [enabled, warmSprite]);

  const onBlur = useCallback(() => {
    if (debugEnabled()) dlog("hoverpreview", "onBlur");
    setIsHovered(false);
  }, []);

  useEffect(() => {
    return () => {
      if (enterTimer.current) window.clearTimeout(enterTimer.current);
    };
  }, []);

  const canPreloadVideo = !!previewUrl && isVideoUrl(inspectUrl) && !isConnectionConstrained();
  const preloadVideoUrl = canPreloadVideo ? previewUrl : null;

  const isPreviewVideo = isVideoCandidate(inspectUrl);
  const isAnimatedImage = isAnimatedImageUrl(inspectUrl);
  const showVideo = isHovered && isPreviewVideo;
  const showAnimatedImage = isHovered && isAnimatedImage;

  useEffect(() => {
    if (!debugEnabled()) return;
    dlog("hoverpreview", "preview path", {
      isHovered,
      inspectUrl,
      type: isPreviewVideo ? "video" : isAnimatedImage ? "webp" : "none",
      showVideo,
      showAnimatedImage,
    });
  }, [isHovered, showVideo, showAnimatedImage, inspectUrl, isPreviewVideo, isAnimatedImage]);

  const hoverHandlers = useMemo(
    () => ({ onMouseEnter, onMouseLeave, onFocus, onBlur }),
    [onMouseEnter, onMouseLeave, onFocus, onBlur]
  );

  return {
    isHovered,
    showVideo,
    showAnimatedImage,
    videoUrl: (showVideo ? previewUrl : null) ?? null,
    animatedImageUrl: (showAnimatedImage ? previewUrl : null) ?? null,
    hoverHandlers,
    viewportRef: viewportElementRef,
    preloadVideoUrl: preloadVideoUrl ?? null,
  };
}
