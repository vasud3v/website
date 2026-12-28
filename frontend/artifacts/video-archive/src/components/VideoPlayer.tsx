import { useEffect, useRef, useState, useCallback } from "react";
import { isDirectVideoUrl } from "../lib/video-source";
import {
  Play,
  Pause,
  SpeakerHigh,
  SpeakerLow,
  SpeakerSlash,
  CornersOut,
  CornersIn,
  ArrowUUpRight,
  PictureInPicture,
  GearSix,
  ArrowClockwise,
  ArrowCounterClockwise,
  ArrowRight,
  Rectangle,
  SpinnerGap,
  WarningCircle,
} from "@phosphor-icons/react";

export interface VideoQualityOption {
  url: string;
  label: string;
}

export interface VideoProgressState {
  currentTime: number;
  duration: number;
  playing: boolean;
}

interface VideoPlayerProps {
  /** Direct media URL. Omit when an external engine (e.g. hls.js/MSE)
   *  attaches to the video element itself. */
  src?: string;
  /** Ordered proxied manifest URLs for the hover timeline preview player
   *  (HLS). When omitted, the preview clones `src` instead. */
  previewCandidates?: string[];
  poster?: string;
  title?: string;
  autoPlay?: boolean;
  /** Autoplay is muted by default so browsers do not block it. */
  startMuted?: boolean;
  qualities?: VideoQualityOption[];
  activeQualityUrl?: string;
  onQualityChange?: (url: string) => void;
  onError?: (detail: { code?: number; message?: string; src: string }) => void;
  onProgress?: (state: VideoProgressState) => void;
  onReload?: () => void;
  onAutoDowngrade?: (fromUrl: string) => void;
  videoRef?: React.RefObject<HTMLVideoElement | null>;
  className?: string;
  /** Live mode: hides the seek bar / duration / hover preview, shows a LIVE
   *  indicator and loops finite (VOD-as-live) sources — matching how the
   *  source site presents its fake-live loops. True live manifests (duration
   *  Infinity via liveDurationInfinity) also get a Go-to-live button. */
  live?: boolean;
  /** Jump back to the live edge; provided only for true live manifests. */
  onGoLive?: () => void;
  /** Transient status pill (e.g. "Reconnecting…") shown over the video while
   *  the engine is auto-recovering a stall. */
  statusText?: string | null;
  /** Optional one-click mirror switch shown inside the Reconnecting pill. */
  onNextMirror?: () => void;
  /** Optional theater-mode toggle rendered next to Fullscreen on desktop. */
  theaterMode?: boolean;
  onToggleTheater?: () => void;
  /** Optional storage key for "Resume from MM:SS" (defaults to src). */
  resumeKey?: string;
  /** Optional "Up next" countdown overlay shown when a VOD finishes. */
  upNextTitle?: string;
  onPlayNext?: () => void;
  /** Optional start position in seconds (e.g. from ?t= deep-link). */
  startAt?: number;
}

const VOL_STORAGE_KEY = "chuglii_player_volume";
const MUTED_STORAGE_KEY = "chuglii_player_muted";
const RESUME_PREFIX = "chuglii_resume:";

function readStoredVolume(): number {
  if (typeof window === "undefined") return 1;
  try {
    const raw = window.localStorage.getItem(VOL_STORAGE_KEY);
    const n = raw !== null ? Number.parseFloat(raw) : NaN;
    return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 1;
  } catch {
    return 1;
  }
}

function readStoredMuted(fallback: boolean): boolean {
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(MUTED_STORAGE_KEY);
    if (raw === "1") return true;
    if (raw === "0") return false;
  } catch { /* ignore */ }
  return fallback;
}

function readResumeTime(key: string | undefined): number {
  if (!key || typeof window === "undefined") return 0;
  try {
    const raw = window.localStorage.getItem(RESUME_PREFIX + key);
    const n = raw ? Number.parseFloat(raw) : NaN;
    return Number.isFinite(n) && n >= 15 ? n : 0;
  } catch {
    return 0;
  }
}

function writeResumeTime(key: string | undefined, time: number, dur: number): void {
  if (!key || typeof window === "undefined" || !Number.isFinite(dur) || dur < 120) return;
  try {
    if (time < 15 || time > dur * 0.95) {
      window.localStorage.removeItem(RESUME_PREFIX + key);
    } else {
      window.localStorage.setItem(RESUME_PREFIX + key, String(Math.floor(time)));
    }
  } catch { /* storage full/blocked */ }
}

// Scale guard: skip all background warming/prefetch for data-saver users
// and very slow connections - at fleet scale this is the difference between
// polite background traffic and a bandwidth incident on metered networks.
const isConstrainedConnection = (): boolean => {
  try {
    const conn = (navigator as unknown as { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
    if (!conn) return false;
    if (conn.saveData) return true;
    const et = conn.effectiveType || "";
    return et === "slow-2g" || et === "2g";
  } catch {
    return false;
  }
};

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export function VideoPlayer({
  src,
  previewCandidates,
  poster,
  title,
  autoPlay = false,
  startMuted = autoPlay,
  qualities = [],
  activeQualityUrl,
  onQualityChange,
  onError,
  onProgress,
  onReload,
  onAutoDowngrade,
  videoRef: externalRef,
  className = "",
  live = false,
  onGoLive,
  statusText = null,
  onNextMirror,
  theaterMode = false,
  onToggleTheater,
  resumeKey,
  upNextTitle,
  onPlayNext,
  startAt,
}: VideoPlayerProps) {
  const internalRef = useRef<HTMLVideoElement>(null);
  const videoRef = externalRef || internalRef;
  const containerRef = useRef<HTMLDivElement>(null);
  const hideTimer = useRef<number | null>(null);
  const noticeTimer = useRef<number | null>(null);
  const onProgressRef = useRef(onProgress);

  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [buffered, setBuffered] = useState(0);
  const [volume, setVolume] = useState<number>(() => readStoredVolume());
  const [muted, setMuted] = useState<boolean>(() => (autoPlay ? startMuted : readStoredMuted(startMuted)));
  const [resumePrompt, setResumePrompt] = useState<number | null>(null);
  const [volumeHud, setVolumeHud] = useState<string | null>(null);
  const [speedBoost, setSpeedBoost] = useState(false);
  const [upNextCountdown, setUpNextCountdown] = useState<number | null>(null);
  const volumeHudTimerRef = useRef<number | null>(null);
  const holdBoostTimerRef = useRef<number | null>(null);
  const preBoostRateRef = useRef(1);
  const upNextTimerRef = useRef<number | null>(null);
  const resumeCheckedRef = useRef<string | null>(null);
  const lastResumeSavedAtRef = useRef(0);
  const effectiveResumeKey = !live ? (resumeKey || src || "") : "";
  const [needsTap, setNeedsTap] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [showControls, setShowControls] = useState(true);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const errorRef = useRef(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [hoverTime, setHoverTime] = useState<number | null>(null);
  const [hoverX, setHoverX] = useState(0);
  const [mainDims, setMainDims] = useState<{ w: number; h: number } | null>(null);
  const seekRowRef = useRef<HTMLDivElement | null>(null);
  const [stallNotice, setStallNotice] = useState<string | null>(null);
  const stallTimer = useRef<number | null>(null);

  // Live mode: loop finite sources (VOD-as-live, matching the upstream
  // player); on true live (duration Infinity) loop is a harmless no-op.
  useEffect(() => {
    const v = videoRef.current;
    if (v) v.loop = live;
  }, [live, videoRef]);

  // True live manifests get onGoLive from the HLS engine (manifest-level
  // live detection); VOD-as-live sources only get the loop + live chrome.
  const trueLive = live && !!onGoLive;
  const startupStallTimer = useRef<number | null>(null);
  const lastDowngradeAt = useRef(0);
  const playRequested = useRef(false);
  const lastProgressValue = useRef(0);
  // Probed total byte size of the current direct media (from Content-Range).
  const mediaSizeRef = useRef(0);
  const prefetchKickoffTimerRef = useRef<number | null>(null);

  const clearHideTimer = useCallback(() => {
    if (hideTimer.current) { window.clearTimeout(hideTimer.current); hideTimer.current = null; }
  }, []);

  const clearNoticeTimer = useCallback(() => {
    if (noticeTimer.current) { window.clearTimeout(noticeTimer.current); noticeTimer.current = null; }
  }, []);

  const showNotice = useCallback((message: string, delay: number) => {
    clearNoticeTimer();
    setStallNotice(message);
    noticeTimer.current = window.setTimeout(() => {
      setStallNotice(null);
      noticeTimer.current = null;
    }, delay);
  }, [clearNoticeTimer]);

  const scheduleHide = useCallback(() => {
    clearHideTimer();
    if (!videoRef.current?.paused) {
      hideTimer.current = window.setTimeout(() => { setShowControls(false); setShowSettings(false); }, 2800);
    }
  }, [clearHideTimer, videoRef]);

  const revealControls = useCallback(() => { setShowControls(true); scheduleHide(); }, [scheduleHide]);

  useEffect(() => {
    onProgressRef.current = onProgress;
  }, [onProgress]);

  useEffect(() => {
    setError(false); errorRef.current = false; setLoading(true); setPlaying(false); setCurrentTime(0); setDuration(0); setBuffered(0);
    setErrorMessage(null); setStallNotice(null); setNeedsTap(false);
    setMuted(autoPlay ? startMuted : readStoredMuted(startMuted));
    setResumePrompt(null);
    setUpNextCountdown(null);
    setSpeedBoost(false);
    if (upNextTimerRef.current) { window.clearInterval(upNextTimerRef.current); upNextTimerRef.current = null; }
    if (holdBoostTimerRef.current) { window.clearTimeout(holdBoostTimerRef.current); holdBoostTimerRef.current = null; }
    resumeCheckedRef.current = null;
    lastResumeSavedAtRef.current = 0;
    if (stallTimer.current) { window.clearTimeout(stallTimer.current); stallTimer.current = null; }
    if (startupStallTimer.current) { window.clearTimeout(startupStallTimer.current); startupStallTimer.current = null; }
    if (prefetchKickoffTimerRef.current) { window.clearTimeout(prefetchKickoffTimerRef.current); prefetchKickoffTimerRef.current = null; }
    clearNoticeTimer();
    // Reset hover preview & prefetch state so a new source never reuses the
    // previous video's segment list, byte size, or aborted controller.
    previewInitRef.current = false;
    lastPreviewSeekRef.current = 0;
    warmerAbortRef.current = true;
    warmStartedRef.current = null;
    warmSegmentsRef.current = null;
    mediaSizeRef.current = 0;
    prefetchStartedRef.current = false;
    prefetchAbortRef.current?.abort();
    prefetchAbortRef.current = null;
    if (previewHlsRef.current) { try { previewHlsRef.current.destroy(); } catch { /* noop */ } previewHlsRef.current = null; }
    playRequested.current = autoPlay;
    lastProgressValue.current = 0;
  }, [src, autoPlay, startMuted, clearNoticeTimer]);

  useEffect(() => () => {
    if (stallTimer.current) window.clearTimeout(stallTimer.current);
    if (startupStallTimer.current) window.clearTimeout(startupStallTimer.current);
    if (noticeTimer.current) window.clearTimeout(noticeTimer.current);
    if (prefetchKickoffTimerRef.current) window.clearTimeout(prefetchKickoffTimerRef.current);
    if (volumeHudTimerRef.current) window.clearTimeout(volumeHudTimerRef.current);
    if (holdBoostTimerRef.current) window.clearTimeout(holdBoostTimerRef.current);
    if (upNextTimerRef.current) window.clearInterval(upNextTimerRef.current);
  }, []);

  useEffect(() => {
    const doc = document as any;
    // Safari < 16.4 and older Samsung Internet only expose the prefixed
    // property/event, so the icon used to stick on "Fullscreen" there and the
    // toggle could only ever request, never exit.
    const onFsChange = () => setFullscreen(Boolean(doc.fullscreenElement ?? doc.webkitFullscreenElement));
    doc.addEventListener("fullscreenchange", onFsChange);
    doc.addEventListener("webkitfullscreenchange", onFsChange);
    const v = videoRef.current as any;
    const onWebkitBegin = () => setFullscreen(true);
    const onWebkitEnd = () => setFullscreen(false);
    if (v) {
      v.addEventListener("webkitbeginfullscreen", onWebkitBegin);
      v.addEventListener("webkitendfullscreen", onWebkitEnd);
    }
    return () => {
      doc.removeEventListener("fullscreenchange", onFsChange);
      doc.removeEventListener("webkitfullscreenchange", onFsChange);
      if (v) {
        v.removeEventListener("webkitbeginfullscreen", onWebkitBegin);
        v.removeEventListener("webkitendfullscreen", onWebkitEnd);
      }
    };
  }, [videoRef]);

  useEffect(() => () => clearHideTimer(), [clearHideTimer]);

  const clearStartupStallTimer = useCallback(() => {
    if (startupStallTimer.current) { window.clearTimeout(startupStallTimer.current); startupStallTimer.current = null; }
  }, []);

  const triggerStartupRecovery = useCallback((reason: string) => {
    const now = Date.now();
    if (now - lastDowngradeAt.current < 12000) return;
    lastDowngradeAt.current = now;
    if (qualities.length > 1 && onAutoDowngrade) {
      showNotice("Slow/blocked stream - trying lower quality...", 4000);
      onAutoDowngrade(activeQualityUrl || src || "");
      return;
    }
    showNotice(reason, 4000);
    onReload?.();
  }, [activeQualityUrl, onAutoDowngrade, onReload, qualities.length, showNotice, src]);

  const armStartupStallTimer = useCallback((delay = 9000) => {
    clearStartupStallTimer();
    startupStallTimer.current = window.setTimeout(() => {
      const v = videoRef.current;
      if (!v || errorRef.current) return;
      const noProgress = !Number.isFinite(v.currentTime) || v.currentTime <= 0.1;
      const notReady = v.readyState < 2;
      const noBuffer = !v.buffered.length || v.buffered.end(0) < 0.5;
      if (playRequested.current && (noProgress || notReady || noBuffer)) {
        triggerStartupRecovery("Stream taking too long - retrying...");
      }
    }, delay);
  }, [clearStartupStallTimer, triggerStartupRecovery, videoRef]);

  const togglePlay = useCallback(() => {
    const v = videoRef.current; if (!v) return;
    if (v.paused || v.ended) {
      playRequested.current = true;
      armStartupStallTimer(9000);
      v.play()
        .then(() => setNeedsTap(false))
        .catch((err: unknown) => {
          if ((err as DOMException)?.name === "NotAllowedError") {
            setNeedsTap(true);
            clearStartupStallTimer();
          }
        });
    } else {
      playRequested.current = false;
      clearStartupStallTimer();
      v.pause();
    }
  }, [armStartupStallTimer, clearStartupStallTimer, videoRef]);

  const showVolumeHud = useCallback((label: string) => {
    setVolumeHud(label);
    if (volumeHudTimerRef.current) window.clearTimeout(volumeHudTimerRef.current);
    volumeHudTimerRef.current = window.setTimeout(() => {
      setVolumeHud(null);
      volumeHudTimerRef.current = null;
    }, 900);
  }, []);

  const toggleMute = useCallback(() => {
    const v = videoRef.current; if (!v) return;
    v.muted = !v.muted; setMuted(v.muted);
    if (!v.muted && v.volume === 0) {
      v.volume = 0.5;
      setVolume(0.5);
      try { window.localStorage.setItem(VOL_STORAGE_KEY, "0.5"); } catch { /* ignore */ }
    }
    try { window.localStorage.setItem(MUTED_STORAGE_KEY, v.muted ? "1" : "0"); } catch { /* ignore */ }
    showVolumeHud(v.muted ? "Muted" : `${Math.round(v.volume * 100)}%`);
  }, [showVolumeHud, videoRef]);

  const changeVolume = useCallback((val: number) => {
    const v = videoRef.current; if (!v) return;
    const next = Math.min(1, Math.max(0, val));
    v.volume = next; v.muted = next === 0; setVolume(next); setMuted(next === 0);
    try {
      window.localStorage.setItem(VOL_STORAGE_KEY, String(next));
      window.localStorage.setItem(MUTED_STORAGE_KEY, next === 0 ? "1" : "0");
    } catch { /* ignore */ }
    showVolumeHud(next === 0 ? "Muted" : `${Math.round(next * 100)}%`);
  }, [showVolumeHud, videoRef]);

  const seek = useCallback((time: number) => {
    const v = videoRef.current; if (!v || !Number.isFinite(time)) return;
    // Seek-intent prefetch: warm the exact target region BEFORE the decoder
    // issues its own request, so the seek lands on data that is already in
    // flight or in cache. Forced (no throttle) - an explicit seek is the
    // strongest possible signal of where data is needed next.
    prefetchRegionAt(time, true);
    v.currentTime = Math.min(Math.max(0, time), v.duration || time); setCurrentTime(v.currentTime);
    // Keep the preview decoder mirrored so its buffer stays warm.
    const pv = previewVideoRef.current;
    if (pv && previewInitRef.current && !previewHoveringRef.current) {
      try { pv.currentTime = v.currentTime; } catch { /* not ready */ }
    }
  }, [videoRef]);

  const emitProgress = useCallback((playing: boolean) => {
    const v = videoRef.current;
    if (!v) return;
    onProgressRef.current?.({
      currentTime: v.currentTime || 0,
      duration: Number.isFinite(v.duration) ? v.duration : 0,
      playing,
    });
  }, [videoRef]);

  const toggleFullscreen = useCallback(async () => {
    const el = containerRef.current as any; const v = videoRef.current as any; if (!el) return;
    const doc = document as any;
    try {
      if (doc.fullscreenElement ?? doc.webkitFullscreenElement) {
        if (doc.exitFullscreen) await doc.exitFullscreen();
        else doc.webkitExitFullscreen?.();
        return;
      }
      // Unprefixed, then the prefixed element API (Safari <= 16.3, old
      // Samsung Internet), then iOS, where a div can never be made fullscreen
      // and only <video> supports it.
      if (el.requestFullscreen) await el.requestFullscreen();
      else if (el.webkitRequestFullscreen) el.webkitRequestFullscreen();
      else v?.webkitEnterFullscreen?.();
    } catch {
      // Denied by the embedder's permissions policy: the native video path is
      // the only thing left (a no-op off iOS).
      try { v?.webkitEnterFullscreen?.(); } catch { /* nothing left */ }
    }
  }, [videoRef]);

  const togglePiP = useCallback(async () => {
    const v = videoRef.current as any; if (!v) return;
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else if (v.requestPictureInPicture) await v.requestPictureInPicture();
    } catch {}
  }, [videoRef]);

  const setRate = useCallback((rate: number) => {
    const v = videoRef.current; if (!v) return;
    v.playbackRate = rate; setPlaybackRate(rate); setShowSettings(false);
  }, [videoRef]);

  // ─── Skip ±N seconds (buttons, keyboard, double-tap zones) ────────────
  const [skipFlash, setSkipFlash] = useState<{ dir: number; delta: number; nonce: number } | null>(null);
  const flashTimer = useRef<number | null>(null);

  const seekRelative = useCallback((delta: number) => {
    const v = videoRef.current; if (!v) return;
    seek(v.currentTime + delta);
    setSkipFlash({ dir: delta < 0 ? -1 : 1, delta: Math.abs(delta), nonce: Date.now() });
    if (flashTimer.current) window.clearTimeout(flashTimer.current);
    flashTimer.current = window.setTimeout(() => setSkipFlash(null), 650);
    revealControls();
  }, [revealControls, seek, videoRef]);

  useEffect(() => () => {
    if (flashTimer.current) window.clearTimeout(flashTimer.current);
  }, []);

  // ─── Live hover preview (muted video plays at the hovered position) ──
  const previewVideoRef = useRef<HTMLVideoElement | null>(null);
  const previewHlsRef = useRef<{ destroy: () => void } | null>(null);
  const previewInitRef = useRef(false);
  const lastPreviewSeekRef = useRef(0);
  const previewHoveringRef = useRef(false);

  const ensurePreviewEngine = useCallback(() => {
    if (previewInitRef.current) return;
    const hasHlsCandidates = Boolean(previewCandidates && previewCandidates.length > 0);
    // Direct media sources get the same live hover preview (a second muted
    // decoder seeking on the same file). Playability is detected two ways:
    // a recognisable media URL (mp4/webm), or the main video having already
    // decoded a video track (covers proxied URLs whose path hides the real
    // filename, e.g. /api/player/stream?url=...get_file/...). Embed/iframe
    // URLs never satisfy either, so they are excluded instead of painting
    // a black box.
    const srcIsDirect = Boolean(src && isDirectVideoUrl(src));
    const srcIsMedia = Boolean(videoRef.current && videoRef.current.videoWidth > 0);
    if (!hasHlsCandidates && !srcIsDirect && !srcIsMedia) return;
    const pv = previewVideoRef.current;
    if (!pv) return; // box not rendered yet; a later call retries
    previewInitRef.current = true;
    pv.muted = true;
    if (hasHlsCandidates) {
      // Always drive HLS previews through hls.js (even where the browser claims
      // native HLS support): native HLS VOD buffering downloads the whole stream,
      // while hls.js keeps a bounded warm buffer around the playhead.
      import("hls.js").then(({ default: Hls }) => {
        if (previewHlsRef.current) return;
        const hls = new Hls({
          enableWorker: false,
          autoStartLoad: true,
          // Prefetch horizon: keep ~3 min of low-rendition stream buffered
          // ahead of the preview playhead so timeline hovers land in the warm
          // buffer and paint instantly. Segments are served with long-lived
          // immutable cache headers, so everything fetched here also sticks
          // in the browser HTTP cache across reloads.
          maxBufferLength: 180,
          maxMaxBufferLength: 400,
          // Bound in-memory back-buffer; positions outside it are re-served
          // instantly from the browser HTTP cache by the segment warmer.
          backBufferLength: 600,
        });
        previewHlsRef.current = hls;
        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          try { hls.currentLevel = 0; } catch { /* lowest rendition */ }
        });
        hls.on(Hls.Events.ERROR, (_e, data) => {
          if (data?.fatal) { try { hls.destroy(); } catch { /* noop */ } previewHlsRef.current = null; }
        });
        hls.loadSource(previewCandidates![0]);
        hls.attachMedia(pv);
      }).catch(() => { /* preview unavailable */ });
    } else if ((srcIsDirect || srcIsMedia) && src) {
      pv.src = src;
      maybePrefetchDirectFile();
    }
  }, [previewCandidates, src, videoRef]);

  // Whole-file prefetch for short direct files (MP4 leaks): a single
  // background fetch populates the browser HTTP cache AND the Cloudflare
  // edge cache (the proxy serves these with long-lived immutable headers),
  // after which every timeline position - hover preview or main seek - is
  // instant. Larger files get a spread prefetch: grid-aligned 2MB chunks at
  // 8 anchor points across the timeline so random scrub positions land near
  // warm data (and seed the worker's edge chunk cache for everyone).
  const prefetchStartedRef = useRef(false);
  const prefetchAbortRef = useRef<AbortController | null>(null);
  const maybePrefetchDirectFile = useCallback(() => {
    if (prefetchStartedRef.current || !src) return;
    prefetchStartedRef.current = true;
    if (isConstrainedConnection()) return;
    // Only run fetch()-based cache prefetch on same-origin URLs (e.g. our /api/
    // proxy); cross-origin video hosts like desi49.vip lack CORS headers and
    // throw noisy "blocked by CORS policy" errors on fetch().
    try {
      if (new URL(src, window.location.href).origin !== window.location.origin) return;
    } catch { return; }
    const kickoff = async () => {
      try {
        // Wait until the main video is actually playing so startup isn't
        // competing for bandwidth.
        const v = videoRef.current;
        if (v && v.paused) {
          await new Promise<void>((resolve) => {
            const onPlay = () => { v.removeEventListener("playing", onPlay); resolve(); };
            v.addEventListener("playing", onPlay);
            window.setTimeout(resolve, 20000); // give up waiting eventually
          });
        }
        const probe = await fetch(src, { method: "GET", headers: { Range: "bytes=0-0" } });
        const cr = probe.headers.get("Content-Range");
        probe.body?.cancel().catch(() => {});
        const total = cr ? parseInt(cr.split("/")[1] || "0", 10) : 0;
        mediaSizeRef.current = total;
        if (!total) return;
        if (total <= 64 * 1024 * 1024) {
          // Small/medium file: fetch fully once. This 200 response is stored
          // in the browser HTTP cache and (via the worker) the edge cache,
          // making every seek and hover instant everywhere.
          const ac = new AbortController();
          prefetchAbortRef.current = ac;
          await fetch(src, { signal: ac.signal }); // warms the HTTP cache
          return;
        }
        // Large file: spread 2MB chunks across 8 anchor points so random
        // timeline positions land near prefetched data, plus the worker's
        // background full-warm kicks in from the first range request.
        const CHUNK = 2 * 1024 * 1024;
        const SPREADS = 8;
        for (let i = 0; i < SPREADS; i++) {
          if (prefetchAbortRef.current?.signal.aborted) return;
          // Adaptive: pause while the main player is buffer-starved.
          for (let waits = 0; waits < 15; waits++) {
            const mv = videoRef.current;
            const buf = mv?.buffered;
            const ahead = mv && buf && buf.length ? buf.end(buf.length - 1) - mv.currentTime : 99;
            if (!mv || mv.paused || ahead >= 15) break;
            if (prefetchAbortRef.current?.signal.aborted) return;
            await new Promise((r) => setTimeout(r, 2000));
          }
          const frac = (i + 0.5) / SPREADS;
          const start = Math.max(0, Math.floor((frac * total) / CHUNK) * CHUNK);
          try {
            const r = await fetch(src, { headers: { Range: `bytes=${start}-${start + CHUNK - 1}` } });
            await r.arrayBuffer();
          } catch { /* skip failed chunk */ }
        }
      } catch { /* prefetch is best-effort */ }
    };
    prefetchKickoffTimerRef.current = window.setTimeout(() => {
      prefetchKickoffTimerRef.current = null;
      void kickoff();
    }, 8000);
  }, [src, videoRef]);

  useEffect(() => () => {
    prefetchAbortRef.current?.abort();
  }, []);

  // Resume the follow-the-playhead loop after a hover ends: re-sync to the
  // main position and keep buffering so future hovers stay instant.
  const resumePreviewFollow = useCallback(() => {
    previewHoveringRef.current = false;
    const pv = previewVideoRef.current;
    const v = videoRef.current;
    if (!pv || !v) return;
    try {
      if (Math.abs(pv.currentTime - v.currentTime) > 1) pv.currentTime = v.currentTime;
      if (!v.paused && !v.ended && pv.paused) pv.play().catch(() => { /* autoplay guard */ });
    } catch { /* not ready */ }
  }, [videoRef]);

  const updatePreviewSeek = useCallback((time: number) => {
    ensurePreviewEngine();
    const pv = previewVideoRef.current;
    if (!pv || !Number.isFinite(time) || time < 0) return;
    previewHoveringRef.current = true;
    const now = Date.now();
    if (now - lastPreviewSeekRef.current < 100) return;
    lastPreviewSeekRef.current = now;
    try {
      const target = Math.min(time, pv.duration || time);
      // While the cursor rests, the preview PLAYS live from the hovered
      // position (YouTube-style); while it moves, re-seek when the pointer
      // drifts out of sync. Inside the warm buffer a seek is an instant
      // local hop; outside it fetches just the one fragment.
      if (Math.abs(pv.currentTime - target) > 0.8) pv.currentTime = target;
      if (pv.paused) pv.play().catch(() => { /* autoplay guard */ });
    } catch { /* not seekable yet */ }
  }, [ensurePreviewEngine]);

  // ─── Region prefetcher (hover + seek-intent) ─────────────────────────
  // Warms the exact region under the cursor / seek target BEFORE the decoder
  // requests it - this is what makes scrubbing to arbitrary ("random")
  // durations feel instant.
  //   HLS: fetch the covering fragment + the next one from the warmer's
  //   parsed list. MP4: range-fetch a 2MB GRID-ALIGNED chunk at the target
  //   position - the alignment matches the worker's chunk-cache keys, so a
  //   warmed chunk is a colo cache hit for every later request that touches
  //   the same 2MB window (and kicks the worker's one-time full-warm for
  //   small files). Skipped when the preview buffer already covers the
  //   target. `force` bypasses the hover throttle (used by explicit seeks).
  const hoverPrefetchAtRef = useRef(0);
  const prefetchRegionAt = useCallback((time: number, force: boolean) => {
    const now = Date.now();
    if (!force && now - hoverPrefetchAtRef.current < 400) return;
    hoverPrefetchAtRef.current = now;
    try {
      const pv = previewVideoRef.current;
      if (pv) {
        for (let i = 0; i < pv.buffered.length; i++) {
          if (time >= pv.buffered.start(i) - 2 && time <= pv.buffered.end(i)) return; // already warm
        }
      }
      const segs = warmSegmentsRef.current;
      if (segs && segs.length) {
        let acc = 0;
        let idx = -1;
        for (let i = 0; i < segs.length; i++) {
          if (time < acc + segs[i].dur) { idx = i; break; }
          acc += segs[i].dur;
        }
        if (idx === -1) idx = segs.length - 1;
        void fetch(segs[idx].url).then((r) => r.arrayBuffer()).catch(() => { /* best-effort */ });
        void fetch(segs[Math.min(idx + 1, segs.length - 1)].url).then((r) => r.arrayBuffer()).catch(() => { /* best-effort */ });
        return;
      }
      const total = mediaSizeRef.current;
      const v = videoRef.current;
      if (total > 0 && v && Number.isFinite(v.duration) && v.duration > 0 && src) {
        const frac = Math.min(0.99, Math.max(0, time / v.duration));
        // Grid-aligned 2MB chunk: matches the worker's chunk-cache keys.
        const CHUNK = 2 * 1024 * 1024;
        const start = Math.max(0, Math.floor((frac * total) / CHUNK) * CHUNK);
        void fetch(src, { headers: { Range: `bytes=${start}-${start + CHUNK - 1}` } })
          .then((r) => r.arrayBuffer()).catch(() => { /* best-effort */ });
      }
    } catch { /* best-effort */ }
  }, [previewVideoRef, videoRef, src]);

  const prefetchHoverRegion = useCallback((time: number) => prefetchRegionAt(time, false), [prefetchRegionAt]);

  // Follow loop: the preview decoder plays (muted, lowest rendition) mirrored
  // to the main playhead whenever the main video plays, so its buffer is
  // always warm around the current position and hover previews feel realtime.
  useEffect(() => {
    const id = window.setInterval(() => {
      const pv = previewVideoRef.current;
      const v = videoRef.current;
      if (!pv || !v || !previewInitRef.current || previewHoveringRef.current) return;
      try {
        if (v.paused || v.ended) { if (!pv.paused) pv.pause(); return; }
        if (pv.paused) pv.play().catch(() => { /* autoplay guard */ });
        if (Math.abs(pv.currentTime - v.currentTime) > 6) pv.currentTime = v.currentTime;
      } catch { /* not ready */ }
    }, 3000);
    return () => window.clearInterval(id);
  }, [videoRef]);

  // Once the main video proves its src is decodable media (metadata with a
  // video track), arm the preview engine even without a pre-warm timer -
  // this is what turns on hover previews for proxied-MP4 categories.
  useEffect(() => {
    if (previewInitRef.current) return;
    if (previewCandidates && previewCandidates.length > 0) return;
    if (!mainDims || mainDims.w <= 0) return;
    ensurePreviewEngine();
  }, [mainDims, previewCandidates, ensurePreviewEngine]);

  // ─── Background segment cache-warmer ─────────────────────────────────
  // Sequentially fetches the low-rendition segments into the browser HTTP
  // cache (immutable, week-long) starting near the playhead and wrapping to
  // the start. After warming, ANY hover/seek position paints instantly -
  // hls.js hits the disk cache instead of the slow origin CDN. Pauses while
  // the main player is buffer-starved so playback is never sacrificed.
  const warmerAbortRef = useRef(false);
  const warmStartedRef = useRef<string | null>(null);
  // Parsed segment list shared with the hover-prefetcher so hovering a cold
  // region can instantly warm exactly the fragments under the cursor.
  const warmSegmentsRef = useRef<{ url: string; dur: number }[] | null>(null);
  const warmSegmentCache = useCallback(async (manifestUrl: string) => {
    if (warmStartedRef.current === manifestUrl) return;
    warmStartedRef.current = manifestUrl;
    warmerAbortRef.current = false;
    if (isConstrainedConnection()) return;
    // Only run fetch()-based cache prefetch on same-origin URLs (e.g. our /api/
    // proxy); cross-origin hosts lack CORS headers and throw CORS errors on fetch().
    try {
      if (new URL(manifestUrl, window.location.href).origin !== window.location.origin) return;
    } catch { return; }
    try {
      const res = await fetch(manifestUrl);
      const text = await res.text();
      const segs: { url: string; dur: number }[] = [];
      let pendingDur = 0;
      for (const raw of text.split("\n")) {
        const line = raw.trim();
        if (line.startsWith("#EXTINF:")) {
          pendingDur = parseFloat(line.slice(8).split(",")[0]) || 0;
        } else if (line && !line.startsWith("#")) {
          segs.push({ url: line.startsWith("/") ? `${window.location.origin}${line}` : line, dur: pendingDur });
          pendingDur = 0;
        }
      }
      if (!segs.length) return;
      warmSegmentsRef.current = segs;

      // Start at the segment nearest the current playhead, then wrap around
      // so the region the user is actually watching warms first.
      const mv = videoRef.current;
      const totalDur = segs.reduce((a, s) => a + s.dur, 0);
      const startT = mv && Number.isFinite(mv.duration) ? mv.currentTime : 0;
      let startIdx = totalDur > 0
        ? Math.min(segs.length - 1, Math.max(0, Math.floor((startT / totalDur) * segs.length)))
        : 0;
      const order = [...segs.keys()].slice(startIdx).concat([...segs.keys()].slice(0, startIdx));

      const BUDGET_BYTES = 120 * 1024 * 1024;
      let fetchedBytes = 0;
      // Three parallel fetch lanes triple the warm coverage rate; segments
      // are small and the edge cache makes repeats cheap.
      let next = 0;
      const lane = async () => {
        while (true) {
          if (warmerAbortRef.current || fetchedBytes > BUDGET_BYTES) return;
          const i = order[next]; next += 1;
          if (i === undefined) return;
          // Adaptive backoff: don't compete with a buffer-starved main player.
          for (let waits = 0; waits < 30; waits++) {
            const v = videoRef.current;
            const buf = v?.buffered;
            const ahead = v && buf && buf.length ? buf.end(buf.length - 1) - v.currentTime : 99;
            if (!v || v.paused || ahead >= 15) break;
            if (warmerAbortRef.current) return;
            await new Promise((r) => setTimeout(r, 2000));
          }
          if (warmerAbortRef.current) return;
          try {
            const r = await fetch(segs[i].url);
            const ab = await r.arrayBuffer(); // consume -> stored in HTTP cache
            fetchedBytes += ab.byteLength;
          } catch { /* skip failed segment */ }
        }
      };
      await Promise.all([lane(), lane(), lane()]);
    } catch { /* warming is best-effort */ }
  }, [videoRef]);

  useEffect(() => () => { warmerAbortRef.current = true; }, []);

  // Pre-warm: start the preview decoder shortly after the main video begins
  // loading so the first hover is already instant near the playhead.
  useEffect(() => {
    const hasPreview = Boolean(previewCandidates && previewCandidates.length > 0) || isDirectVideoUrl(src);
    if (!hasPreview) return;
    const t = window.setTimeout(() => ensurePreviewEngine(), 5000);
    const t2 = previewCandidates?.length
      ? window.setTimeout(() => warmSegmentCache(previewCandidates[0]), 4000)
      : undefined;
    return () => { window.clearTimeout(t); if (t2) window.clearTimeout(t2); };
  }, [ensurePreviewEngine, previewCandidates, src, warmSegmentCache]);

  useEffect(() => () => {
    if (previewHlsRef.current) { try { previewHlsRef.current.destroy(); } catch { /* noop */ } previewHlsRef.current = null; }
  }, []);

  const onTimeUpdate = () => {
    const v = videoRef.current; if (!v) return;
    setCurrentTime(v.currentTime);
    emitProgress(!v.paused && !v.ended);
    if (v.buffered.length > 0) { try { setBuffered(v.buffered.end(v.buffered.length - 1)); } catch {} }
    if (v.currentTime > 0.25 || v.readyState >= 3) {
      clearStartupStallTimer();
      playRequested.current = false;
      lastProgressValue.current = v.currentTime;
      setNeedsTap(false);
    }
    if (effectiveResumeKey && Number.isFinite(v.duration) && v.duration >= 120) {
      const now = Date.now();
      if (now - lastResumeSavedAtRef.current >= 5000) {
        lastResumeSavedAtRef.current = now;
        writeResumeTime(effectiveResumeKey, v.currentTime, v.duration);
      }
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.defaultPrevented) return;
    const target = e.target as HTMLElement | null;
    const tag = target?.tagName?.toLowerCase();
    if (tag === "input" || tag === "select" || tag === "textarea" || tag === "button" || tag === "a" || target?.isContentEditable) return;
    switch (e.key.toLowerCase()) {
      case " ": case "k": e.preventDefault(); togglePlay(); break;
      case "arrowleft": case "j": e.preventDefault(); seekRelative(-5); break;
      case "arrowright": case "l": e.preventDefault(); seekRelative(5); break;
      case "arrowup": e.preventDefault(); changeVolume(volume + 0.05); revealControls(); break;
      case "arrowdown": e.preventDefault(); changeVolume(volume - 0.05); revealControls(); break;
      case "m": e.preventDefault(); toggleMute(); break;
      case "f": e.preventDefault(); toggleFullscreen(); break;
    }
  };

  const progress = duration > 0 ? (currentTime / duration) * 100 : 0;
  const bufferedPct = duration > 0 ? (buffered / duration) * 100 : 0;
  const VolumeIcon = muted || volume === 0 ? SpeakerSlash : volume < 0.5 ? SpeakerLow : SpeakerHigh;
  const activeQuality = qualities.length === 1
    ? qualities[0].label
    : (qualities.find((q) => q.url === (activeQualityUrl || src))?.label || "Quality");

  // Live hover preview box: fixed size derived from the MAIN video's aspect
  // ratio (same content, same AR), so the box never jumps when the preview
  // decoder loads and works for both portrait and landscape sources.
  const previewAvailable = Boolean(previewCandidates && previewCandidates.length > 0)
    || isDirectVideoUrl(src)
    || Boolean(mainDims && mainDims.w > 0);
  const previewAr = mainDims && mainDims.w > 0 ? mainDims.w / mainDims.h : 16 / 9;
  // Responsive preview width: on small mobile screens, clamp adaptively so it doesn't cover the whole player
  const seekRowW = seekRowRef.current?.offsetWidth || 0;
  const PREVIEW_MAX_W = Math.min(200, Math.max(120, Math.floor((seekRowW || 320) * 0.45)));
  const PREVIEW_MAX_H = Math.min(130, Math.max(75, Math.floor(PREVIEW_MAX_W / (previewAr || 16 / 9))));
  const previewBoxW = Math.round(Math.min(PREVIEW_MAX_W, PREVIEW_MAX_H * previewAr));
  const previewBoxH = Math.round(previewBoxW / previewAr);
  // Keep the floating preview inside the seek-bar bounds at the edges.
  const clampedHoverX = hoverTime !== null && seekRowW > 0
    ? Math.min(Math.max(hoverX, previewBoxW / 2 + 6), seekRowW - previewBoxW / 2 - 6)
    : hoverX;

  const lastTouchTimestamp = useRef(0);
  const lastTouchTap = useRef<{ time: number; x: number; y: number }>({ time: 0, x: 0, y: 0 });

  const handleVideoSurfaceClick = useCallback((e: React.MouseEvent<HTMLVideoElement>) => {
    // Ignore synthetic click event triggered by mobile browser right after touch
    if (Date.now() - lastTouchTimestamp.current < 600) return;
    // On desktop, if controls are hidden, clicking video reveals them; if shown, toggles play
    if (!showControls) {
      revealControls();
      return;
    }
    togglePlay();
  }, [showControls, revealControls, togglePlay]);

  const handleVideoSurfaceDoubleClick = useCallback((e: React.MouseEvent<HTMLVideoElement>) => {
    if (Date.now() - lastTouchTimestamp.current < 600) return;
    // YouTube-style zones: left/right thirds skip ±10s, center fullscreen.
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) { toggleFullscreen(); return; }
    const x = e.clientX - rect.left;
    if (x < rect.width * 0.35) seekRelative(-10);
    else if (x > rect.width * 0.65) seekRelative(10);
    else toggleFullscreen();
  }, [seekRelative, toggleFullscreen]);

  const handleTouchEnd = useCallback((e: React.TouchEvent) => {
    const target = e.target as HTMLElement | null;
    // If touch was on interactive controls, don't intercept
    if (target?.closest("button, input, a, select, [role='button'], .group\\/seek")) return;

    lastTouchTimestamp.current = Date.now();
    const touch = e.changedTouches[0];
    if (!touch) return;
    const now = Date.now();
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const x = touch.clientX - rect.left;
    const y = touch.clientY - rect.top;

    const timeDiff = now - lastTouchTap.current.time;
    const distDiff = Math.hypot(x - lastTouchTap.current.x, y - lastTouchTap.current.y);

    if (timeDiff < 320 && distDiff < 45) {
      // Mobile double-tap detected!
      lastTouchTap.current = { time: 0, x: 0, y: 0 };
      if (x < rect.width * 0.35) {
        seekRelative(-10);
      } else if (x > rect.width * 0.65) {
        seekRelative(10);
      } else {
        toggleFullscreen();
      }
      return;
    }

    lastTouchTap.current = { time: now, x, y };
    // Mobile single tap:
    if (!showControls) {
      revealControls();
    } else {
      setShowControls(false);
      setShowSettings(false);
    }
  }, [showControls, revealControls, seekRelative, toggleFullscreen]);

  const startHoldBoost = useCallback(() => {
    const v = videoRef.current;
    if (!v || live || v.paused || v.ended) return;
    if (holdBoostTimerRef.current) window.clearTimeout(holdBoostTimerRef.current);
    holdBoostTimerRef.current = window.setTimeout(() => {
      holdBoostTimerRef.current = null;
      const cur = videoRef.current;
      if (!cur || cur.paused || cur.ended) return;
      preBoostRateRef.current = cur.playbackRate || 1;
      cur.playbackRate = 2;
      setSpeedBoost(true);
    }, 450);
  }, [live, videoRef]);

  const endHoldBoost = useCallback(() => {
    if (holdBoostTimerRef.current) {
      window.clearTimeout(holdBoostTimerRef.current);
      holdBoostTimerRef.current = null;
    }
    if (speedBoost && videoRef.current) {
      videoRef.current.playbackRate = preBoostRateRef.current || 1;
      setSpeedBoost(false);
    }
  }, [speedBoost, videoRef]);

  const cancelUpNext = useCallback(() => {
    if (upNextTimerRef.current) {
      window.clearInterval(upNextTimerRef.current);
      upNextTimerRef.current = null;
    }
    setUpNextCountdown(null);
  }, []);

  const handleEndedWithCountdown = useCallback(() => {
    setPlaying(false);
    emitProgress(false);
    setShowControls(true);
    playRequested.current = false;
    clearStartupStallTimer();
    if (effectiveResumeKey) writeResumeTime(effectiveResumeKey, 0, duration);
    if (!live && onPlayNext && upNextTitle) {
      cancelUpNext();
      setUpNextCountdown(5);
      upNextTimerRef.current = window.setInterval(() => {
        setUpNextCountdown((prev) => {
          if (prev === null || prev <= 1) {
            if (upNextTimerRef.current) {
              window.clearInterval(upNextTimerRef.current);
              upNextTimerRef.current = null;
            }
            onPlayNext();
            return null;
          }
          return prev - 1;
        });
      }, 1000);
    }
  }, [cancelUpNext, clearStartupStallTimer, duration, effectiveResumeKey, emitProgress, live, onPlayNext, upNextTitle]);

  return (
    <div
      ref={containerRef}
      className={`group/player relative w-full h-full bg-black overflow-hidden select-none outline-none touch-manipulation ${className}`}
      onMouseMove={revealControls}
      onMouseLeave={() => { endHoldBoost(); if (playing) { setShowControls(false); setShowSettings(false); } }}
      onTouchStart={() => { revealControls(); startHoldBoost(); }}
      onTouchEnd={(e) => { endHoldBoost(); handleTouchEnd(e); }}
      onTouchCancel={endHoldBoost}
      onWheel={(e) => {
        if (!playing || !showControls) return;
        if (Math.abs(e.deltaY) < 4) return;
        e.preventDefault();
        changeVolume(volume + (e.deltaY < 0 ? 0.05 : -0.05));
      }}
      tabIndex={0}
      onKeyDown={handleKeyDown}
      role="region"
      aria-label={title ? `Video player: ${title}` : "Video player"}
    >
      <video
        ref={videoRef}
        src={src || undefined}
        poster={poster}
        autoPlay={autoPlay}
        muted={muted}
        playsInline
        preload="metadata"
        {...({ referrerPolicy: "no-referrer" } as any)}
        className="w-full h-full object-contain"
        onClick={handleVideoSurfaceClick}
        onDoubleClick={handleVideoSurfaceDoubleClick}
        onPlay={() => { setPlaying(true); emitProgress(true); scheduleHide(); if (playRequested.current) armStartupStallTimer(9000); }}
        onPause={() => { setPlaying(false); emitProgress(false); setShowControls(true); clearHideTimer(); }}
        onEnded={handleEndedWithCountdown}
        onTimeUpdate={onTimeUpdate}
        onVolumeChange={() => { const v = videoRef.current; if (v) { setMuted(v.muted); setVolume(v.volume); } }}
        onDurationChange={() => setDuration(videoRef.current?.duration || 0)}
        onLoadedMetadata={() => {
          const mv = videoRef.current;
          if (mv) {
            const storedVol = readStoredVolume();
            mv.volume = storedVol;
            setVolume(storedVol);
          }
          const d = mv?.duration || 0;
          setDuration(d);
          if (mv && mv.videoWidth && mv.videoHeight) setMainDims({ w: mv.videoWidth, h: mv.videoHeight });
          if (effectiveResumeKey && Number.isFinite(d) && d >= 120 && resumeCheckedRef.current !== effectiveResumeKey) {
            resumeCheckedRef.current = effectiveResumeKey;
            if (startAt && startAt > 0 && startAt < d) {
              seek(startAt);
            } else {
              const saved = readResumeTime(effectiveResumeKey);
              if (saved > 0 && saved < d * 0.95) setResumePrompt(saved);
            }
          } else if (startAt && startAt > 0 && Number.isFinite(d) && startAt < d) {
            seek(startAt);
          }
          setLoading(false);
        }}
        onLoadedData={() => { setLoading(false); if (playRequested.current) armStartupStallTimer(9000); }}
        onWaiting={() => {
          setLoading(true);
          if (stallTimer.current) window.clearTimeout(stallTimer.current);
          stallTimer.current = window.setTimeout(() => {
            const now = Date.now();
            if (now - lastDowngradeAt.current < 8000) return;
            if (qualities.length > 1 && onAutoDowngrade) {
              lastDowngradeAt.current = now;
              showNotice("Slow network - switching to lower quality...", 3500);
              onAutoDowngrade(activeQualityUrl || src || "");
            } else {
              showNotice("Buffering... slow network detected", 3000);
            }
          }, 2800);
          if (playRequested.current) armStartupStallTimer(9000);
        }}
        onCanPlay={() => { setLoading(false); setError(false); errorRef.current = false; if (stallTimer.current) { window.clearTimeout(stallTimer.current); stallTimer.current = null; } }}
        onPlaying={() => { setLoading(false); emitProgress(true); clearStartupStallTimer(); playRequested.current = false; setNeedsTap(false); if (stallTimer.current) { window.clearTimeout(stallTimer.current); stallTimer.current = null; } }}
        onStalled={() => { setLoading(true); if (playRequested.current) armStartupStallTimer(7000); }}
        onError={() => {
          const v = videoRef.current;
          setLoading(false); setError(true); errorRef.current = true;
          setErrorMessage(v?.error?.message || null);
          clearStartupStallTimer(); clearNoticeTimer();
          playRequested.current = false;
          if (stallTimer.current) { window.clearTimeout(stallTimer.current); stallTimer.current = null; }
          onError?.({ code: v?.error?.code, message: v?.error?.message, src: src || "" });
        }}
      />

      <div className={`pointer-events-none absolute inset-x-0 top-0 h-28 bg-gradient-to-b from-black/70 via-black/20 to-transparent transition-opacity duration-300 ${showControls || !playing ? "opacity-100" : "opacity-0"}`} />
      <div className={`pointer-events-none absolute inset-x-0 bottom-0 h-40 bg-gradient-to-t from-black/80 via-black/30 to-transparent transition-opacity duration-300 ${showControls || !playing ? "opacity-100" : "opacity-0"}`} />

      {volumeHud && (
        <div className="absolute left-1/2 -translate-x-1/2 top-14 sm:top-16 z-20 pointer-events-none">
          <div className="inline-flex items-center gap-1.5 rounded-lg bg-black/75 backdrop-blur-md border border-white/10 px-3 py-1 text-xs font-semibold text-white tabular-nums shadow-lg">
            <span>{volumeHud}</span>
          </div>
        </div>
      )}

      {speedBoost && (
        <div className="absolute left-1/2 -translate-x-1/2 top-4 z-20 pointer-events-none">
          <div className="inline-flex items-center gap-1.5 rounded-full bg-black/80 backdrop-blur-md border border-cyan-400/40 px-3 py-1 text-xs font-bold text-cyan-300 shadow-lg">
            <span>2x speed</span>
          </div>
        </div>
      )}

      {upNextCountdown !== null && upNextTitle && onPlayNext && (
        <div className="absolute inset-0 z-30 flex items-center justify-center bg-black/70 backdrop-blur-xs p-4">
          <div className="max-w-sm w-full rounded-2xl bg-zinc-950/95 border border-white/15 p-5 text-center shadow-2xl space-y-3">
            <p className="text-[11px] uppercase tracking-wider text-white/50">Up next in {upNextCountdown}s</p>
            <p className="text-sm font-semibold text-white line-clamp-2">{upNextTitle}</p>
            <div className="flex items-center justify-center gap-2 pt-1">
              <button
                type="button"
                onClick={() => { cancelUpNext(); onPlayNext(); }}
                className="inline-flex items-center gap-1.5 rounded-xl bg-cyan-500 hover:bg-cyan-400 px-4 py-2 text-xs font-semibold text-white transition-colors cursor-pointer"
              >
                <Play size={13} weight="fill" /> Play now
              </button>
              <button
                type="button"
                onClick={cancelUpNext}
                className="rounded-xl bg-white/10 hover:bg-white/20 px-4 py-2 text-xs font-medium text-white/80 hover:text-white transition-colors cursor-pointer"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {stallNotice && (
        <div className="absolute left-3 top-14 sm:left-4 sm:top-16 z-20 pointer-events-none">
          <div className="inline-flex items-center gap-2 rounded-lg bg-black/70 backdrop-blur-md border border-white/10 px-3 py-1.5 text-[11px] sm:text-xs text-white/90 shadow-lg">
            <SpinnerGap size={13} className="animate-spin text-cyan-400" />
            <span>{stallNotice}</span>
          </div>
        </div>
      )}

      {statusText && (
        <div className="absolute left-1/2 -translate-x-1/2 bottom-16 z-20">
          <div className="inline-flex items-center gap-2 rounded-lg bg-black/80 backdrop-blur-md border border-amber-400/30 px-3 py-1.5 text-[11px] sm:text-xs text-white/90 shadow-lg">
            <SpinnerGap size={13} className="animate-spin text-amber-400 shrink-0" />
            <span>{statusText}</span>
            {onNextMirror && /reconnect/i.test(statusText) && (
              <button
                type="button"
                onClick={onNextMirror}
                className="ml-1 inline-flex items-center gap-1 rounded-md bg-white/15 hover:bg-white/25 px-2 py-0.5 text-[11px] font-semibold text-white transition-colors cursor-pointer"
              >
                Next mirror <ArrowRight size={11} weight="bold" />
              </button>
            )}
          </div>
        </div>
      )}

      {resumePrompt !== null && !live && (
        <div className="absolute left-3 sm:left-4 bottom-20 z-20">
          <div className="inline-flex items-center gap-2 rounded-xl bg-black/85 backdrop-blur-md border border-white/15 px-3 py-2 text-[11px] sm:text-xs text-white shadow-xl">
            <span>Resume from <strong className="tabular-nums font-semibold">{formatTime(resumePrompt)}</strong>?</span>
            <button
              type="button"
              onClick={() => {
                seek(resumePrompt);
                setResumePrompt(null);
              }}
              className="rounded-md bg-cyan-500 hover:bg-cyan-400 px-2.5 py-1 text-[11px] font-semibold text-white transition-colors cursor-pointer"
            >
              Resume
            </button>
            <button
              type="button"
              onClick={() => {
                writeResumeTime(effectiveResumeKey, 0, duration);
                setResumePrompt(null);
              }}
              className="rounded-md bg-white/10 hover:bg-white/20 px-2 py-1 text-[11px] text-white/80 hover:text-white transition-colors cursor-pointer"
            >
              Start over
            </button>
          </div>
        </div>
      )}

      {/* Skip feedback ripple (buttons / keyboard / double-tap zones). */}
      <style>{`@keyframes chuglii-skip-pop { 0% { transform: scale(0.55); opacity: 0; } 30% { transform: scale(1); opacity: 1; } 100% { transform: scale(1.18); opacity: 0; } } .chuglii-skip-flash { animation: chuglii-skip-pop 650ms ease-out forwards; }`}</style>
      {skipFlash && (
        <div key={skipFlash.nonce} className={`chuglii-skip-flash pointer-events-none absolute top-1/2 -translate-y-1/2 z-20 ${skipFlash.dir < 0 ? "left-6 sm:left-10" : "right-6 sm:right-10"}`}>
          <div className="flex flex-col items-center justify-center w-16 h-16 rounded-full bg-black/60 backdrop-blur-md border border-white/20 text-white">
            {skipFlash.dir < 0 ? <ArrowCounterClockwise size={24} weight="fill" /> : <ArrowClockwise size={24} weight="fill" />}
            <span className="text-[10px] font-bold">{skipFlash.delta}s</span>
          </div>
        </div>
      )}

      <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
        {loading && !error && (
          <div className="pointer-events-auto flex items-center justify-center w-16 h-16 rounded-full bg-black/45 backdrop-blur-md border border-white/10">
            <SpinnerGap size={30} className="text-cyan-400 animate-spin" />
          </div>
        )}
        {!loading && !error && !playing && (
          <button type="button" onClick={togglePlay} className="pointer-events-auto flex items-center justify-center w-14 h-14 sm:w-20 sm:h-20 rounded-full bg-cyan-500/90 hover:bg-cyan-400 text-white shadow-2xl shadow-cyan-500/30 backdrop-blur-sm transition-all duration-200 hover:scale-105 active:scale-95" aria-label={needsTap ? "Tap to play video" : "Play video"}>
            <Play size={26} weight="fill" className="ml-1 sm:hidden" />
            <Play size={34} weight="fill" className="ml-1 hidden sm:block" />
          </button>
        )}
        {error && (
          <div className="pointer-events-auto flex flex-col items-center gap-3 p-6 rounded-2xl bg-black/60 backdrop-blur-md border border-white/10 text-center max-w-sm mx-4">
            <div className="w-12 h-12 rounded-full bg-amber-500/15 text-amber-400 flex items-center justify-center"><WarningCircle size={28} weight="bold" /></div>
            <div>
              <p className="text-sm font-semibold text-white">Playback failed</p>
              <p className="text-xs text-white/60 mt-1">{errorMessage || "This stream may be unavailable or expired. Try another mirror if one is listed."}</p>
            </div>
            {onReload && (
              <button type="button" onClick={onReload} className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-cyan-500 hover:bg-cyan-400 text-white text-xs font-semibold transition-colors">
                <ArrowClockwise size={14} weight="bold" /> Retry / Next source
              </button>
            )}
          </div>
        )}
      </div>

      <div className={`absolute inset-x-0 top-0 p-2.5 sm:p-4 flex items-start justify-between gap-2 sm:gap-3 transition-opacity duration-300 ${showControls || !playing ? "opacity-100" : "opacity-0 pointer-events-none"}`}>
        <div className="min-w-0 flex-1">{title && <p className="text-xs sm:text-sm md:text-base font-semibold text-white/95 line-clamp-1 drop-shadow pr-1">{title}</p>}</div>
        <div className="relative shrink-0">
          {!live && (
            <button type="button" onClick={() => setShowSettings((s) => !s)} className="inline-flex items-center gap-1 sm:gap-1.5 px-2 sm:px-2.5 py-1 sm:py-1.5 rounded-lg bg-black/45 hover:bg-black/65 backdrop-blur-md border border-white/10 text-white text-[11px] sm:text-xs font-semibold transition-colors" aria-label="Video settings">
              <GearSix size={14} weight="bold" /><span>{qualities.length > 0 ? activeQuality : "Settings"}</span>
            </button>
          )}
          {showSettings && (
            <div className="absolute right-0 top-full mt-2 w-48 sm:w-52 max-w-[calc(100vw-32px)] rounded-xl bg-zinc-950/95 backdrop-blur-xl border border-white/10 shadow-2xl p-2 z-20">
              {qualities.length > 1 && (
                <>
                  <p className="px-2 py-1.5 text-[11px] font-semibold uppercase tracking-wider text-white/45">Quality</p>
                  {qualities.map((q) => {
                    const active = q.url === (activeQualityUrl || src);
                    return (
                      <button key={q.url} type="button" onClick={() => { onQualityChange?.(q.url); setShowSettings(false); }} className={`w-full flex items-center justify-between px-2.5 py-2 rounded-lg text-sm transition-colors ${active ? "bg-cyan-500/20 text-cyan-300" : "text-white/85 hover:bg-white/10 hover:text-white"}`}>
                        <span>{q.label}</span>{active && <span className="w-1.5 h-1.5 rounded-full bg-cyan-400" />}
                      </button>
                    );
                  })}
                  <div className="my-1.5 border-t border-white/10" />
                </>
              )}
              {qualities.length === 1 && (
                <>
                  <p className="px-2 py-1.5 text-[11px] font-semibold uppercase tracking-wider text-white/45">Quality</p>
                  <div className="w-full flex items-center justify-between px-2.5 py-2 rounded-lg text-sm text-white/85">
                    <span>{qualities[0].label}</span><span className="text-[10px] text-white/40">source</span>
                  </div>
                  <div className="my-1.5 border-t border-white/10" />
                </>
              )}
              <p className="px-2 py-1.5 text-[11px] font-semibold uppercase tracking-wider text-white/45">Speed</p>
              <div className="flex flex-wrap gap-1 px-1 pb-1">
                {[0.5, 0.75, 1, 1.25, 1.5, 2].map((r) => (
                  <button key={r} type="button" onClick={() => setRate(r)} className={`px-2 py-1 rounded-md text-xs font-medium transition-colors ${playbackRate === r ? "bg-cyan-500/20 text-cyan-300" : "text-white/70 hover:bg-white/10 hover:text-white"}`}>{r}x</button>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>

      <div className={`absolute inset-x-0 bottom-0 px-2.5 sm:px-4 pb-2.5 sm:pb-4 transition-opacity duration-300 ${showControls || !playing ? "opacity-100" : "opacity-0 pointer-events-none"}`}>
        {live ? (
          <div className="relative mb-2.5 sm:mb-3 h-5 flex items-center" aria-hidden>
            <div className="absolute inset-x-0 h-1 rounded-full bg-white/10">
              <div className="absolute inset-y-0 left-0 right-0 rounded-full bg-red-500/80 animate-pulse" />
            </div>
          </div>
        ) : (
        <div ref={seekRowRef} className="group/seek relative mb-2 sm:mb-3 h-6 sm:h-5 flex items-center touch-none"
          onMouseMove={(e) => { const rect = (e.currentTarget as HTMLDivElement).getBoundingClientRect(); const pct = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)); setHoverTime(pct * duration); setHoverX(e.clientX - rect.left); if (duration > 0) { updatePreviewSeek(pct * duration); prefetchHoverRegion(pct * duration); } }}
          onMouseLeave={() => { setHoverTime(null); resumePreviewFollow(); }}
          onTouchMove={(e) => { const touch = e.touches[0]; if (!touch) return; const rect = (e.currentTarget as HTMLDivElement).getBoundingClientRect(); const pct = Math.min(1, Math.max(0, (touch.clientX - rect.left) / rect.width)); setHoverTime(pct * duration); setHoverX(touch.clientX - rect.left); if (duration > 0) { updatePreviewSeek(pct * duration); prefetchHoverRegion(pct * duration); } }}
          onTouchEnd={() => { setHoverTime(null); resumePreviewFollow(); }}
        >
          {/* Live hover preview: the muted low-rendition decoder plays at
              the hovered position right above the seek bar. Always mounted
              so its warm hls.js buffer survives between hovers. Only for
              sources we can actually decode (HLS candidates or direct
              MP4/WebM); embed-only videos show the timestamp alone. */}
          <div
            className="absolute bottom-full mb-1 -translate-x-1/2 flex flex-col items-center pointer-events-none z-30"
            style={{ left: hoverTime !== null ? clampedHoverX : -9999, visibility: hoverTime !== null ? "visible" : "hidden" }}
          >
            {previewAvailable && (
              <div className="mb-1 rounded-md border border-white/20 shadow-lg bg-black overflow-hidden" style={{ width: `${previewBoxW}px`, height: `${previewBoxH}px` }}>
                <video
                  ref={previewVideoRef}
                  muted
                  playsInline
                  preload="auto"
                  className="w-full h-full object-contain"
                  aria-hidden
                />
              </div>
            )}
            <div className="px-2 py-1 rounded-md bg-black/90 border border-white/10 text-[11px] font-medium text-white tabular-nums">
              {hoverTime !== null && duration > 0 ? formatTime(hoverTime) : ""}
            </div>
          </div>
          <div className="absolute inset-x-0 h-1 group-hover/seek:h-1.5 rounded-full bg-white/20 transition-all pointer-events-none">
            <div className="absolute inset-y-0 left-0 rounded-full bg-white/30" style={{ width: `${bufferedPct}%` }} />
            <div className="absolute inset-y-0 left-0 rounded-full bg-cyan-400" style={{ width: `${progress}%` }} />
          </div>
          <div className="absolute top-1/2 -translate-y-1/2 w-3.5 h-3.5 rounded-full bg-cyan-400 shadow-[0_0_0_4px_rgba(34,211,238,0.2)] opacity-100 sm:opacity-0 sm:group-hover/seek:opacity-100 transition-opacity pointer-events-none" style={{ left: `calc(${progress}% - 7px)` }} />
          <input type="range" min={0} max={duration || 0} step={0.1} value={currentTime} onChange={(e) => seek(Number(e.target.value))} className="absolute inset-0 w-full h-full opacity-0 cursor-pointer touch-none" aria-label="Seek" />
        </div>
        )}

        <div className="flex items-center gap-1.5 sm:gap-3 flex-nowrap w-full">
          <button type="button" onClick={togglePlay} className="p-1.5 sm:p-2 rounded-lg text-white hover:bg-white/10 transition-colors shrink-0" aria-label={playing ? "Pause" : "Play"}>
            {playing ? <Pause size={22} weight="fill" /> : <Play size={22} weight="fill" />}
          </button>
          {live ? (
            <span className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md bg-red-500/20 border border-red-500/40 text-[10px] sm:text-[11px] font-bold uppercase tracking-wider text-red-400 shrink-0">
              <span className="w-1.5 h-1.5 rounded-full bg-red-500 animate-pulse" />
              Live{mainDims?.h ? ` · ${mainDims.h}p` : ""}
            </span>
          ) : (
            <>
              <button type="button" onClick={() => seekRelative(-5)} className="relative p-1.5 sm:p-2 rounded-lg text-white hover:bg-white/10 transition-colors shrink-0" aria-label="Back 5 seconds">
                <ArrowCounterClockwise size={19} weight="fill" />
                <span className="absolute inset-0 flex items-center justify-center text-[9px] font-bold pt-0.5 pointer-events-none">5</span>
              </button>
              <button type="button" onClick={() => seekRelative(5)} className="relative p-1.5 sm:p-2 rounded-lg text-white hover:bg-white/10 transition-colors shrink-0" aria-label="Forward 5 seconds">
                <ArrowClockwise size={19} weight="fill" />
                <span className="absolute inset-0 flex items-center justify-center text-[9px] font-bold pt-0.5 pointer-events-none">5</span>
              </button>
            </>
          )}
          <div className="flex items-center gap-1 group/vol shrink-0">
            <button type="button" onClick={toggleMute} className="p-1.5 sm:p-2 rounded-lg text-white hover:bg-white/10 transition-colors" aria-label={muted ? "Unmute" : "Mute"}>
              <VolumeIcon size={20} weight="fill" />
            </button>
            <input type="range" min={0} max={1} step={0.05} value={muted ? 0 : volume} onChange={(e) => changeVolume(Number(e.target.value))} className="hidden sm:block w-16 sm:w-20 sm:group-hover/vol:w-24 transition-all accent-cyan-400 h-1" aria-label="Volume" />
          </div>
          {live ? (
            trueLive ? (
              <button
                type="button"
                onClick={onGoLive}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-semibold text-white/85 hover:text-white hover:bg-white/10 transition-colors shrink-0"
                aria-label="Jump to live edge"
              >
                <ArrowUUpRight size={13} weight="bold" />
                Go live
              </button>
            ) : null
          ) : (
            <div className="text-[11px] sm:text-xs md:text-sm font-medium text-white/90 tabular-nums whitespace-nowrap shrink-0">
              <span>{formatTime(currentTime)}</span><span className="text-white/40 mx-0.5 sm:mx-1">/</span><span className="text-white/70">{formatTime(duration)}</span>
            </div>
          )}
          <div className="flex-1 min-w-[4px]" />
          {typeof document !== "undefined" && document.pictureInPictureEnabled && (
            <button type="button" onClick={togglePiP} className="hidden sm:inline-flex p-1.5 sm:p-2 rounded-lg text-white/85 hover:text-white hover:bg-white/10 transition-colors shrink-0" aria-label="Picture in picture"><PictureInPicture size={20} /></button>
          )}
          {onToggleTheater && (
            <button
              type="button"
              onClick={onToggleTheater}
              className="hidden sm:inline-flex p-1.5 sm:p-2 rounded-lg text-white/85 hover:text-white hover:bg-white/10 transition-colors shrink-0"
              aria-label={theaterMode ? "Exit theater mode" : "Theater mode"}
              aria-pressed={theaterMode}
            >
              <Rectangle size={20} weight={theaterMode ? "fill" : "regular"} />
            </button>
          )}
          <button type="button" onClick={toggleFullscreen} className="p-1.5 sm:p-2 rounded-lg text-white/85 hover:text-white hover:bg-white/10 transition-colors shrink-0" aria-label={fullscreen ? "Exit fullscreen" : "Fullscreen"}>
            {fullscreen ? <CornersIn size={20} weight="bold" /> : <CornersOut size={20} weight="bold" />}
          </button>
        </div>
      </div>
    </div>
  );
}
