import { useCallback, useEffect, useRef, useState } from "react";
import Hls from "hls.js";
import { VideoPlayer, type VideoQualityOption } from "./VideoPlayer";

interface HlsVideoPlayerProps {
  /** Ordered proxied manifest URLs; fails over on fatal errors. */
  candidates: string[];
  poster?: string;
  title?: string;
  autoPlay?: boolean;
  /** Quality label from the DB probe (e.g. "660p") used when the manifest
   *  carries no RESOLUTION attribute (single-rendition playlists). */
  sourceQualityLabel?: string;
  /** Fired when every candidate failed — parent should fall back. */
  onExhausted?: () => void;
  /** Per-fragment network source, from the worker's X-Live-Seg / Server-Timing. */
  onSegment?: (where: "edge" | "origin", ms: number | null) => void;
  /** Page-declared live mode (e.g. the sstp fake-live VOD loops). Combined
   *  with manifest-level live detection: either one turns on live UI. */
  live?: boolean;
  /** Seek here as soon as the manifest is parsed (used when hot-swapping
   *  to the remuxed source mid-view so the playhead doesn't jump to 0). */
  startAt?: number;
  /** Optional one-click mirror switch shown inside the Reconnecting pill. */
  onNextMirror?: () => void;
  /** Optional theater-mode toggle rendered next to Fullscreen on desktop. */
  theaterMode?: boolean;
  onToggleTheater?: () => void;
  /** Optional storage key for "Resume from MM:SS". */
  resumeKey?: string;
  /** Optional "Up next" countdown overlay when a VOD finishes. */
  upNextTitle?: string;
  onPlayNext?: () => void;
 }

const AUTO = "hls:auto";
const levelTag = (idx: number) => `hls:level:${idx}`;
const parseLevel = (url: string): number | null => {
  if (url === AUTO) return -1;
  const m = url.match(/^hls:level:(-?\d+)$/);
  return m ? Number(m[1]) : null;
};

/**
 * Plays HLS (m3u8) streams inside the app's native VideoPlayer by attaching
 * hls.js (MSE) to the underlying <video> element. Quality levels from the
 * manifest are surfaced through VideoPlayer's quality menu; fatal network
 * errors fail over to the next candidate URL (preserving position) and
 * onExhausted lets the parent fall back to the iframe edge player.
 */
export function HlsVideoPlayer({
  candidates,
  poster,
  title,
  autoPlay = true,
  sourceQualityLabel,
  onExhausted,
  live,
  startAt,
  onSegment,
  onNextMirror,
  theaterMode,
  onToggleTheater,
  resumeKey,
  upNextTitle,
  onPlayNext,
}: HlsVideoPlayerProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  const candidateIdxRef = useRef(0);
  const retriesRef = useRef(0);
  const exhaustedRef = useRef(false);
  const [levels, setLevels] = useState<VideoQualityOption[]>([]);
  const [activeLevel, setActiveLevel] = useState<string>(AUTO);
  const [manifestLive, setManifestLive] = useState(false);
  // Stable identity for the candidate list: a fresh array with the same
  // contents (every parent render) must not re-init hls.js.
  const candidatesKey = candidates.join("\u0000");
  // Transient "Buffering… / Reconnecting…" pill driven by the stall watchdog.
  const [statusText, setStatusText] = useState<string | null>(null);

  // ── Stall watchdog ────────────────────────────────────────────────────────
  // The upstream segmenter emits some fragments with NO audio track (verified:
  // ~25% of fragments in a sample stream are video-only). When hls.js appends
  // those, the audio SourceBuffer develops a hole while the video buffer keeps
  // growing. The <video> element needs data in EVERY track at the playhead, so
  // playback freezes at the hole and hls.js deadlocks in IDLE (it considers the
  // fragments already buffered and refuses to reload them).
  //
  // Recovery: when the playhead is stuck but at least one SourceBuffer has data
  // well ahead of it (the audio-hole signature — a pure slow-network stall has
  // NO data ahead), seek to the nearest position covered by ALL SourceBuffers,
  // falling back to the furthest buffered position. hls.js then loads/appends
  // around the new position and playback resumes (silent while the source has
  // no audio — the upstream simply lost it).
  const stallRef = useRef({ lastTime: 0, lastProgressAt: 0, jumps: 0, stage: 0 });
  const watchdogRef = useRef<number | null>(null);
  const userUnmutedRef = useRef(false);

  const nativeMetaHandlerRef = useRef<(() => void) | null>(null);
  const nativeTimerRef = useRef<number | null>(null);

  const destroyHls = useCallback(() => {
    if (nativeTimerRef.current !== null) {
      window.clearTimeout(nativeTimerRef.current);
      nativeTimerRef.current = null;
    }
    const v = videoRef.current;
    if (v && nativeMetaHandlerRef.current) {
      v.removeEventListener("loadedmetadata", nativeMetaHandlerRef.current);
      nativeMetaHandlerRef.current = null;
    }
    if (hlsRef.current) {
      const dying = hlsRef.current;
      try {
        dying.destroy();
      } catch {
        /* already destroyed */
      }
      hlsRef.current = null;
      const win = window as unknown as { __hls?: unknown };
      if (win.__hls === dying) delete win.__hls;
    }
  }, []);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || candidates.length === 0) return;
    exhaustedRef.current = false;
    candidateIdxRef.current = 0;
    retriesRef.current = 0;
    setLevels([]);
    setActiveLevel(AUTO);
    setManifestLive(false);
    const onVolumeChange = () => {
      if (!video.muted && video.volume > 0) userUnmutedRef.current = true;
    };
    video.addEventListener("volumechange", onVolumeChange);

    const tryNextCandidate = (keepTime: boolean) => {
      const next = candidateIdxRef.current + 1;
      if (next >= candidates.length) {
        if (!exhaustedRef.current) {
          exhaustedRef.current = true;
          destroyHls();
          onExhausted?.();
        }
        return;
      }
      candidateIdxRef.current = next;
      retriesRef.current = 0;
      const t = keepTime ? video.currentTime || 0 : 0;
      loadCandidate(next, t);
    };

    const loadCandidate = (idx: number, resumeAt: number) => {
      if (watchdogRef.current !== null) {
        window.clearInterval(watchdogRef.current);
        watchdogRef.current = null;
      }
      setStatusText(null);
      destroyHls();
      if (!Hls.isSupported()) {
        // Native HLS (Safari/iOS): direct src on the video element with a
        // startup timeout so a dead upstream cannot hang forever.
        video.src = candidates[idx];
        const onMeta = () => {
          if (nativeTimerRef.current !== null) {
            window.clearTimeout(nativeTimerRef.current);
            nativeTimerRef.current = null;
          }
          nativeMetaHandlerRef.current = null;
          setStatusText(null);
          if (resumeAt > 0) {
            try {
              video.currentTime = resumeAt;
            } catch {
              /* seek before data */
            }
          }
          if (autoPlay) video.play().catch(() => {});
        };
        nativeMetaHandlerRef.current = onMeta;
        video.addEventListener("loadedmetadata", onMeta, { once: true });
        nativeTimerRef.current = window.setTimeout(() => {
          nativeTimerRef.current = null;
          if (video.readyState < 1) {
            tryNextCandidate(false);
          }
        }, 15_000);
        return;
      }
      const hls = new Hls({
        enableWorker: true,
        lowLatencyMode: false,
        backBufferLength: 90,
        // Cap ahead buffer at 30-120s instead of 90-600s so playback starts
        // quickly and doesn't saturate a slow origin downloading 18+ segments
        // simultaneously.
        maxBufferLength: 30,
        maxMaxBufferLength: 120,
        maxBufferSize: 60 * 1000 * 1000,
        // Tolerate small audio/video timestamp gaps instead of stalling.
        maxBufferHole: 0.5,
        nudgeOffset: 0.2,
        nudgeMaxRetry: 5,
        // Do NOT prefetch segment 0 on live streams: live joins at a
        // wall-clock offset, so prefetching segment 0 wastes origin bandwidth
        // and delays the first frame at the actual live position.
        startFragPrefetch: !live,
        // Live manifests report duration=Infinity instead of the sliding
        // window length, so the UI can tell live from VOD.
        liveDurationInfinity: true,
        // Fail fast on dead/timed-out origins instead of hanging for 60s+.
        manifestLoadingTimeOut: 8_000,
        manifestLoadingMaxRetry: 2,
        levelLoadingTimeOut: 8_000,
        levelLoadingMaxRetry: 2,
        fragLoadingTimeOut: 16_000,
        fragLoadingMaxRetry: 5,
        // Single-rendition live loops don't do ABR; skip the extra bandwidth
        // probe at startup so the first frame comes sooner.
        testBandwidth: false,
        abrEwmaDefaultEstimate: 500_000,
        // Surface per-fragment edge-vs-origin for the live badge. hls.js uses
        // the XHR loader by default, so we can read each segment response's
        // worker headers here.
        xhrSetup: (xhr) => {
          if (!onSegment) return;
          xhr.addEventListener("load", () => {
            try {
              const allHeaders = xhr.getAllResponseHeaders() || "";
              if (!/^\s*x-live-seg\s*:/im.test(allHeaders)) return;
              const seg = xhr.getResponseHeader("x-live-seg");
              if (!seg) return;
              const st = /^\s*server-timing\s*:/im.test(allHeaders)
                ? xhr.getResponseHeader("server-timing") || ""
                : "";
              const m = /dur=([\d.]+)/.exec(st);
              onSegment(seg === "edge-hit" ? "edge" : "origin", m ? Math.round(Number(m[1])) : null);
            } catch {
              /* header access can throw; ignore */
            }
          });
        },
      });
      hlsRef.current = hls;
      // Debug handle: lets devtools/console inspect buffer state, levels and
      // events of the live player (harmless in production).
      (window as unknown as { __hls?: unknown }).__hls = hls;

      hls.on(Hls.Events.FRAG_LOADED, () => {
        retriesRef.current = 0;
      });

      // Stall watchdog — see the comment above stallRef for the full story.
      // Escalation ladder (cumulative seconds with no playhead progress):
      //   3.5s  show "Buffering…"                     (harmless)
      //   14s   force hls.js startLoad(playhead)       (internal deadlock)
      //   20s   recoverMediaError / swapAudioCodec     (codec/media fault)
      //   28s   hard reload of the current candidate   (fresh connection)
      //   40s   next candidate, else parent re-resolve (expired token)
      // Any real progress resets the whole ladder.
      const stall = stallRef.current;
      stall.lastTime = 0;
      stall.lastProgressAt = Date.now();
      stall.jumps = 0;
      stall.stage = 0;
      let manifestParsed = false;
      const loadStartedAt = Date.now();
      const setStatus = (s: string | null) => setStatusText((cur) => (cur === s ? cur : s));
      const tick = (): void => {
        const v = videoRef.current;
        const h = hlsRef.current;
        if (!v || !h) return;
        const now = Date.now();
        // Guard against dead/hanging manifests where v.readyState === 0 and
        // v.paused is still true (autoplay has not started yet). Without this,
        // the early paused return below would leave the player stuck forever.
        if (!manifestParsed && v.readyState < 1) {
          const waitingFor = now - loadStartedAt;
          if (waitingFor >= 15_000) {
            window.clearInterval(watchdog);
            watchdogRef.current = null;
            tryNextCandidate(false);
            return;
          }
          if (waitingFor >= 4_000) {
            setStatus("Loading stream…");
          }
          return;
        }
        if (v.paused || v.ended) {
          setStatus(null);
          return;
        }
        if (v.readyState >= 3 && v.currentTime > stall.lastTime + 0.2) {
          stall.lastTime = v.currentTime;
          stall.lastProgressAt = now;
          stall.jumps = 0;
          stall.stage = 0;
          setStatus(null);
          return;
        }
        const stuckFor = now - stall.lastProgressAt;
        if (stuckFor < 3500) return;

        if (stuckFor >= 14_000 && stall.stage < 1) {
          // hls.js sometimes deadlocks in IDLE believing fragments are already
          // buffered. Force it to (re)load around the playhead.
          stall.stage = 1;
          setStatus("Reconnecting…");
          try {
            h.startLoad(v.currentTime);
          } catch {
            /* ignore */
          }
          return;
        }
        if (stuckFor >= 20_000 && stall.stage < 2) {
          stall.stage = 2;
          setStatus("Reconnecting…");
          try {
            h.recoverMediaError();
          } catch {
            try {
              h.swapAudioCodec();
            } catch {
              /* ignore */
            }
          }
          return;
        }
        if (stuckFor >= 28_000 && stall.stage < 3) {
          stall.stage = 3;
          setStatus("Reconnecting…");
          window.clearInterval(watchdog);
          watchdogRef.current = null;
          loadCandidate(candidateIdxRef.current, v.currentTime || 0);
          return;
        }
        if (stuckFor >= 40_000 && stall.stage >= 3) {
          stall.stage = 4;
          window.clearInterval(watchdog);
          watchdogRef.current = null;
          if (candidateIdxRef.current + 1 < candidates.length) {
            candidateIdxRef.current += 1;
            loadCandidate(candidateIdxRef.current, 0);
          } else if (!exhaustedRef.current) {
            // Single source still dead: hand back to the parent so it can
            // re-resolve a fresh token instead of spinning forever.
            exhaustedRef.current = true;
            destroyHls();
            onExhausted?.();
          }
          return;
        }

        setStatus("Buffering…");

        // Audio-hole recovery: some SourceBuffers have data well ahead but not
        // all tracks cover the playhead (the upstream emits video-only frags).
        // Seek to the nearest position covered by ALL tracks.
        const ms = (h as unknown as { bufferController?: { mediaSource?: MediaSource | null } })
          .bufferController?.mediaSource ?? null;
        const sbs: SourceBuffer[] = ms ? Array.from(ms.sourceBuffers) : [];
        if (sbs.length === 0) return;
        const covers = (sb: SourceBuffer, at: number): boolean => {
          for (let i = 0; i < sb.buffered.length; i++) {
            if (sb.buffered.start(i) - 0.05 <= at && at <= sb.buffered.end(i) - 0.05) return true;
          }
          return false;
        };
        const maxEnd = Math.max(
          ...sbs.map((sb) => {
            let e = 0;
            for (let i = 0; i < sb.buffered.length; i++) e = Math.max(e, sb.buffered.end(i));
            return e;
          }),
        );
        const probe = v.currentTime + 0.5;
        if (sbs.every((sb) => covers(sb, probe))) return;
        if (maxEnd < v.currentTime + 2) return;
        let target = maxEnd + 0.25;
        const starts: number[] = [];
        for (const sb of sbs) {
          for (let i = 0; i < sb.buffered.length; i++) {
            const s = sb.buffered.start(i);
            if (s > v.currentTime + 0.5) starts.push(s);
          }
        }
        for (const c of starts.sort((a, b) => a - b)) {
          if (sbs.every((sb) => covers(sb, c))) {
            target = c + 0.1;
            break;
          }
        }
        if (stall.jumps >= 30 || target >= (isFinite(v.duration) ? v.duration - 1 : Infinity)) return;
        stall.jumps += 1;
        stall.lastProgressAt = now;
        try {
          v.currentTime = target;
        } catch {
          /* seek before data */
        }
      };
      const watchdog = window.setInterval(tick, 1000);
      watchdogRef.current = watchdog;

      // Build the quality list from manifest levels. hls.js only knows real
      // heights after the first fragments are parsed, so (re)build on
      // LEVEL_UPDATED too.
      const buildLevels = () => {
        const parsed = (hls.levels || [])
          .map((lvl, idx) => ({
            idx,
            height: lvl.height || 0,
            bitrate: lvl.bitrate || 0,
          }))
          .sort((a, b) =>
            b.height !== a.height ? b.height - a.height : b.bitrate - a.bitrate,
          );
        if (!parsed.length) return;
        const options: VideoQualityOption[] = parsed.length > 1
          ? [
              { url: AUTO, label: "Auto (Best)" },
              ...parsed.map((item) => {
                let label = item.height ? `${item.height}p` : `Level ${item.idx + 1}`;
                if (item.height >= 1080) label += " Full HD";
                else if (item.height >= 720) label += " HD";
                return { url: levelTag(item.idx), label };
              }),
            ]
          : [{ url: levelTag(parsed[0].idx), label: parsed[0].height ? `${parsed[0].height}p` : (sourceQualityLabel || "Source") }];
        setLevels((prev) => (JSON.stringify(prev) === JSON.stringify(options) ? prev : options));
      };
      hls.on(Hls.Events.MANIFEST_PARSED, buildLevels);
      hls.on(Hls.Events.LEVEL_UPDATED, buildLevels);

      // Live detection: hls.js marks playlist details as live for EVENT /
      // sliding-window manifests (no #EXT-X-ENDLIST).
      const detectLive = () => {
        const details = hls.levels[hls.currentLevel]?.details ?? hls.levels[0]?.details;
        if (details) setManifestLive(!!details.live);
      };
      hls.on(Hls.Events.MANIFEST_PARSED, detectLive);
      hls.on(Hls.Events.LEVEL_UPDATED, detectLive);

      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        manifestParsed = true;
        retriesRef.current = 0;
        hls.currentLevel = -1; // adaptive start
        const seekTo = resumeAt > 0 ? resumeAt : (startAt && startAt > 1 ? startAt : 0);
        if (seekTo > 0) {
          try {
            video.currentTime = seekTo;
          } catch {
            /* seek before data */
          }
        } else if (live) {
          // The upstream "live" streams are VOD loops. To make them behave
          // like a real surveillance feed, join at the CURRENT BROADCAST
          // POSITION of the loop — derived from the wall clock so every
          // viewer (and every visit) sees the same advancing "now" moment
          // instead of the recording restarting at 0:00 every time.
          // Join 10s BEHIND the live edge (like real live players) so there
          // is always buffered content to play immediately.
          const dur = hls.levels[0]?.details?.totalduration ?? 0;
          if (dur > 120) {
            try {
              const pos = (((Date.now() / 1000) % dur) - 10 + dur) % dur;
              video.currentTime = pos;
            } catch {
              /* seek before data */
            }
          }
        }
        if (autoPlay) {
          video.play().catch((err: unknown) => {
            const name = (err as { name?: string } | null)?.name;
            // Only fall back to muted autoplay when the browser actually
            // blocks unmuted autoplay (NotAllowedError) on initial load.
            // Never silently re-mute after a stall/reconnect or if the user
            // explicitly unmuted.
            if (name === "NotAllowedError" && resumeAt === 0 && !userUnmutedRef.current) {
              video.muted = true;
              video.play().catch(() => {});
            }
          });
        }
      });

      hls.on(Hls.Events.LEVEL_SWITCHED, (_e, data) => {
        setActiveLevel((current) =>
          current === AUTO ? current : levelTag(data.level),
        );
      });

      hls.on(Hls.Events.ERROR, (_e, data) => {
        if (!data?.fatal) return;
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR && retriesRef.current < 2) {
          retriesRef.current += 1;
          try {
            hls.startLoad();
          } catch {
            tryNextCandidate(true);
          }
        } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          retriesRef.current += 1;
          if (retriesRef.current > 3) {
            tryNextCandidate(true);
            return;
          }
          try {
            // First try a media recovery; on a repeat, also swap the audio
            // codec (the upstream sometimes delivers malformed audio).
            if (retriesRef.current > 1) hls.swapAudioCodec();
            hls.recoverMediaError();
          } catch {
            tryNextCandidate(true);
          }
        } else {
          tryNextCandidate(true);
        }
      });

      hls.loadSource(candidates[idx]);
      hls.attachMedia(video);
    };

    loadCandidate(0, 0);

    return () => {
      video.removeEventListener("volumechange", onVolumeChange);
      if (watchdogRef.current !== null) window.clearInterval(watchdogRef.current);
      destroyHls();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [candidatesKey]);

  const handleQualityChange = useCallback((url: string) => {
    const level = parseLevel(url);
    if (level === null || !hlsRef.current) return;
    hlsRef.current.currentLevel = level;
    setActiveLevel(url);
  }, []);

  const isLive = !!live || manifestLive;

  // Fake-live VOD loops (finite duration): restart at the end, exactly like
  // the source site's player. For true live (Infinity duration) loop is a
  // harmless no-op.
  useEffect(() => {
    const video = videoRef.current;
    if (video) video.loop = isLive;
  }, [isLive]);

  // Jump back to the live edge (true live only — for VOD-as-live the loop
  // already keeps viewers at the newest content).
  const handleGoLive = useCallback(() => {
    const hls = hlsRef.current;
    const video = videoRef.current;
    if (!hls || !video || !manifestLive) return;
    const edge = hls.liveSyncPosition;
    if (edge != null && Number.isFinite(edge)) {
      video.currentTime = edge;
    } else if (Number.isFinite(video.duration) && video.duration > 0) {
      video.currentTime = Math.max(0, video.duration - 2);
    }
    video.play().catch(() => {});
  }, [manifestLive]);

  const handleAutoDowngrade = useCallback(() => {
    const hls = hlsRef.current;
    if (!hls || hls.currentLevel <= 0) return;
    // Step one rendition down from the current locked level.
    hls.currentLevel = hls.currentLevel - 1;
    setActiveLevel(levelTag(hls.currentLevel));
  }, []);

  const handleError = useCallback(() => {
    // Native-path (Safari) errors: fail over to the next candidate.
    if (!hlsRef.current) {
      const video = videoRef.current;
      const next = candidateIdxRef.current + 1;
      if (next < candidates.length && video) {
        candidateIdxRef.current = next;
        video.src = candidates[next];
        video.play().catch(() => {});
      } else if (!exhaustedRef.current) {
        exhaustedRef.current = true;
        onExhausted?.();
      }
    }
  }, [candidates, onExhausted]);

  return (
    <VideoPlayer
      poster={poster}
      title={title}
      autoPlay={autoPlay}
      startMuted={autoPlay}
      qualities={levels}
      activeQualityUrl={activeLevel}
      onQualityChange={handleQualityChange}
      onAutoDowngrade={handleAutoDowngrade}
      onError={handleError}
      videoRef={videoRef}
      previewCandidates={candidates}
      live={isLive}
      onGoLive={manifestLive ? handleGoLive : undefined}
      statusText={statusText}
      onNextMirror={onNextMirror}
      theaterMode={theaterMode}
      onToggleTheater={onToggleTheater}
      resumeKey={resumeKey}
      upNextTitle={upNextTitle}
      onPlayNext={onPlayNext}
    />
  );
}
