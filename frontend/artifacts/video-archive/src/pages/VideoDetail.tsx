import { useRef, useState, useCallback, useEffect, useMemo } from "react";
import { useParams, Link, useLocation, useSearch } from "wouter";
import { useQuery, useQueryClient, keepPreviousData } from "@tanstack/react-query";
import {
  useGetRecording,
  useListRelatedRecordings,
  useGetReactions,
  useToggleReaction,
  getGetRecordingQueryKey,
  getListRelatedRecordingsQueryKey,
  getGetReactionsQueryKey,
  getRecording,
  listRelatedRecordings,
  type ListRelatedRecordingsParams,
} from "@workspace/api-client-react";
import { Layout } from "@/components/Layout";
import { CommentSection } from "@/components/CommentSection";
import { ClipMaker } from "@/components/ClipMaker";
import { VideoCard } from "@/components/VideoCard";
import { PlatformBadge } from "@/components/PlatformBadge";
import { Skeleton } from "@/components/ui/skeleton";
import { OptimizedImage } from "@/components/ui/optimized-image";
import { formatRelativeTime, formatDuration } from "@/lib/formatters";
import { getSessionId } from "@/lib/session";
import { trackView, useListRecommendations } from "@/lib/api";
import { trackActivity } from "@/lib/rum";
import { useAuth } from "@/contexts/AuthContext";
import { useTrackedMutation } from "@/contexts/SyncStatusContext";
import { userApi, recordingToMeta, type CloudCollection, type PerformerFollow } from "@/lib/user-api";
import { addWatchedId } from "@/lib/watched-storage";
import { useRecentlyWatched } from "@/hooks/use-recently-watched";
import { useWatchProgress } from "@/hooks/use-watch-progress";
import { usePreloadRecordings } from "@/hooks/use-preload-recordings";
import { usePlayQueue } from "@/hooks/use-play-queue";
import { QueueBar } from "@/components/QueueBar";
import { EngagementHeatmap } from "@/components/EngagementHeatmap";
import { advanceQueue, nextQueueItem, toQueueItem } from "@/lib/play-queue";
import { proxyUrl } from "@/lib/proxy-url";
import { safeExternalUrl } from "@/lib/safe-url";
import { getSavedFeedUrl, handleSmartBack } from "@/lib/pagination-progress";
import { deriveServers, detectHostLabel, iframeReferrerPolicy } from "@/lib/video-hosts";
import { AdBanner } from "@/components/ads/AdBanner";
import { AdLeaderboard } from "@/components/ads/AdLeaderboard";
import {
  absoluteUrl,
  canonicalUrl,
  isoDuration,
  organizationNode,
  SITE_URL,
  truncate,
  usePageSeo,
  websiteNode,
} from "@/lib/seo";

import {
  WarningCircle, ArrowLeft,
  UserCircle, FilmStrip, ThumbsUp, ThumbsDown, BookmarkSimple, ShareNetwork,
  Check, DownloadSimple, Clock, Play, Code, Playlist,
  FolderSimplePlus, Plus, CaretDown, CaretLeft, CaretRight, ArrowSquareOut, SignIn, CheckCircle, ArrowClockwise,
  Info, MonitorPlay, Heart, ArrowsOutSimple, ArrowsInSimple,
} from "@phosphor-icons/react";
import { cn } from "@/lib/utils";

// Host detection, normalization (Dropload, AnonMP4, LuluStream, VOE, etc.),
// and embed/server derivation are handled centrally in "@/lib/video-hosts".

export default function VideoDetail() {
  const { id } = useParams<{ id: string }>();
  const [, setLocation] = useLocation();
  const searchString = useSearch();
  const jumpToSec = useMemo(() => {
    const raw = new URLSearchParams(searchString).get("t");
    if (!raw) return 0;
    const n = Number.parseInt(raw, 10);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }, [searchString]);
  const backBrowseHref = useMemo(() => getSavedFeedUrl("browse", "/browse"), []);
  const onBackBrowse = useCallback((e?: React.MouseEvent) => {
    if (e && (e.metaKey || e.ctrlKey || e.shiftKey)) return;
    if (e) e.preventDefault();
    handleSmartBack("/browse", "browse", setLocation);
  }, [setLocation]);
  const sessionId = getSessionId();
  const playerRef = useRef<HTMLDivElement>(null);
  // iPhone Safari has no element-level Fullscreen API at all (a <div> can never
  // go fullscreen, and HTMLIFrameElement has no webkitEnterFullscreen), so the
  // button was a dead control there. Only rendered when a path exists.
  const canFullscreen = useMemo(
    () => typeof document !== "undefined"
      && Boolean(document.documentElement.requestFullscreen
        || (document.documentElement as unknown as { webkitRequestFullscreen?: unknown }).webkitRequestFullscreen),
    [],
  );
  const [isPlayerFullscreen, setIsPlayerFullscreen] = useState(false);

  useEffect(() => {
    const doc = document as unknown as {
      fullscreenElement?: Element | null;
      webkitFullscreenElement?: Element | null;
    };
    const onFsChange = () => {
      const fsEl = doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
      setIsPlayerFullscreen(Boolean(playerRef.current && fsEl === playerRef.current));
    };
    document.addEventListener("fullscreenchange", onFsChange);
    document.addEventListener("webkitfullscreenchange", onFsChange);
    return () => {
      document.removeEventListener("fullscreenchange", onFsChange);
      document.removeEventListener("webkitfullscreenchange", onFsChange);
    };
  }, []);

  const togglePlayerFullscreen = useCallback(() => {
    const el = playerRef.current as (HTMLDivElement & { webkitRequestFullscreen?: () => void }) | null;
    const doc = document as Document & {
      webkitFullscreenElement?: Element | null;
      webkitExitFullscreen?: () => void;
    };
    if (doc.fullscreenElement ?? doc.webkitFullscreenElement) {
      if (doc.exitFullscreen) doc.exitFullscreen().catch(() => {});
      else doc.webkitExitFullscreen?.();
    } else if (el?.requestFullscreen) {
      el.requestFullscreen().catch(() => {});
    } else {
      el?.webkitRequestFullscreen?.();
    }
  }, []);
  const recSectionRef = useRef<HTMLDivElement>(null);
  const { user } = useAuth();

  const [playerReloadKey, setPlayerReloadKey] = useState(0);
  const [serverToast, setServerToast] = useState<string | null>(null);
  // Cross-origin iframes give no reliable "failed" signal, so a dead embed is
  // an indefinite black box. After ~10 s we surface the two actions that help.
  const [playerSlow, setPlayerSlow] = useState(false);

  const [activeServer, setActiveServer] = useState(() => {
    if (typeof window === "undefined") return 0;
    const stored = sessionStorage.getItem("vserver");
    const parsed = stored ? Number.parseInt(stored, 10) : 0;
    // A junk sessionStorage value used to yield NaN, which matches no server
    // button (so nothing looked selected) and made index lookups undefined.
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  });
  const [bookmarked, setBookmarked] = useState(false);
  const bookmarkedRef = useRef(false);
  const [watchLater, setWatchLater] = useState(false);
  const watchLaterRef = useRef(false);
  const [copied, setCopied] = useState(false);
  const [embedCopied, setEmbedCopied] = useState(false);
  const [collectionOpen, setCollectionOpen] = useState(false);
  const collectionRef = useRef<HTMLDivElement>(null);
  const [cloudCollections, setCloudCollections] = useState<CloudCollection[]>([]);
  const [newColName, setNewColName] = useState("");
  const [addedToCol, setAddedToCol] = useState<string | null>(null);
  const [creatingCol, setCreatingCol] = useState(false);
  const [addingColId, setAddingColId] = useState<string | null>(null);

  const serverToastTimerRef = useRef<number | null>(null);
  const copiedTimerRef = useRef<number | null>(null);
  const embedCopiedTimerRef = useRef<number | null>(null);
  const colCloseTimerRef = useRef<number | null>(null);

  const showServerToast = useCallback((msg: string, ms = 2400) => {
    if (serverToastTimerRef.current !== null) window.clearTimeout(serverToastTimerRef.current);
    setServerToast(msg);
    serverToastTimerRef.current = window.setTimeout(() => {
      setServerToast(null);
      serverToastTimerRef.current = null;
    }, ms);
  }, []);

  useEffect(() => {
    return () => {
      if (serverToastTimerRef.current !== null) window.clearTimeout(serverToastTimerRef.current);
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
      if (embedCopiedTimerRef.current !== null) window.clearTimeout(embedCopiedTimerRef.current);
      if (colCloseTimerRef.current !== null) window.clearTimeout(colCloseTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!collectionOpen) return;
    const handler = (e: MouseEvent) => {
      if (collectionRef.current && !collectionRef.current.contains(e.target as Node)) {
        setCollectionOpen(false);
      }
    };
    const keyHandler = (e: KeyboardEvent) => {
      if (e.key === "Escape") setCollectionOpen(false);
    };
    document.addEventListener("mousedown", handler);
    document.addEventListener("keydown", keyHandler);
    return () => {
      document.removeEventListener("mousedown", handler);
      document.removeEventListener("keydown", keyHandler);
    };
  }, [collectionOpen]);
  const [recPage, setRecPage] = useState(1);
  const REC_PAGE_SIZE = 12;
  const queryClient = useQueryClient();
  const recentlyWatched = useRecentlyWatched();
  const { data: video, isLoading, isError, refetch: retryRecording } = useGetRecording(id || "", {
    query: { enabled: !!id, queryKey: getGetRecordingQueryKey(id || "") },
  });

  // Performer follow state
  const { data: follows = [] } = useQuery({
    queryKey: ["user", "follows"],
    queryFn: () => userApi.getFollows(),
    enabled: !!user,
  });

  const isFollowing = useMemo(() => {
    if (!video?.username) return false;
    const target = video.username.toLowerCase();
    return (follows as PerformerFollow[]).some((f: PerformerFollow) => (f.performer_username ?? "").toLowerCase() === target);
  }, [follows, video?.username]);

  const followMutation = useTrackedMutation({
    mutationFn: () => userApi.addFollow(video!.username),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["user", "follows"] }),
  });

  const unfollowMutation = useTrackedMutation({
    mutationFn: () => userApi.removeFollow(video!.username),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["user", "follows"] }),
  });

  const handleToggleFollow = () => {
    if (!user) {
      setLocation("/login");
      return;
    }
    if (!video?.username) return;
    if (isFollowing) {
      unfollowMutation.mutate();
    } else {
      followMutation.mutate();
    }
    trackActivity("follow", { meta: { username: video.username, action: isFollowing ? "unfollow" : "follow" } });
  };

  // Playback queue (Playlists â†’ Play all): position is derived from the route,
  // so deep links, back/forward and manual URL edits all stay in sync.
  // nextInQueue is loop-aware (wraps to the first item when loop is on).
  const queue = usePlayQueue();
  const queueIndex = queue ? queue.items.findIndex((it) => it.id === id) : -1;
  const nextInQueue = queue && queueIndex >= 0 ? nextQueueItem(queue, id) : null;

  // Analytics: recording detail view (once per recording mount).
  useEffect(() => {
    if (id) trackActivity("recording_view", { meta: { recording_id: id } });
  }, [id]);

  const { data: related } = useListRelatedRecordings(
    { id: id || "", limit: 12 },
    { query: { enabled: !!id, queryKey: getListRelatedRecordingsQueryKey({ id: id || "", limit: 12 }) } },
  );

  // "More from performer": ALL other videos by the SAME performer (newest first),
  // not a slice of the mixed `related` pool and not capped at 2. `related` above
  // is kept for autoplay + recommendation-rail de-duping.
  const { data: samePerformer, isLoading: samePerformerLoading } = useQuery({
    queryKey: ["recordings", "related-same-performer", id || "", video?.username || ""],
    queryFn: () =>
      listRelatedRecordings({
        id: id || "",
        limit: 24,
        username: video?.username || "",
        same_performer: true,
      } as unknown as ListRelatedRecordingsParams),
    enabled: !!id && !!video?.username,
  });

  const {
    data: recData,
    isLoading: recLoading,
    isFetching: recFetching,
    isError: recError,
  } = useListRecommendations(
    // Per-video "More like this": `id` lets the ranker exclude self + add
    // per-video similarity (migration 029); `exclude` also drops current id.
    { page: recPage, limit: REC_PAGE_SIZE, exclude: id, id: id || "" },
    { enabled: !!id, placeholderData: keepPreviousData, staleTime: 30_000 },
  );

  // Standalone Autoplay recommendation: when not in an explicit playlist queue,
  // pick the next related recording by the same performer or shared tags,
  // falling back to top catalogue recommendation.
  const nextRecommended = useMemo(() => {
    if (!video) return null;
    const fromRelated = related?.find((r) => r.id !== id);
    if (fromRelated) return toQueueItem(fromRelated);
    const fromRecs = recData?.data?.find((r) => r.id !== id);
    if (fromRecs) return toQueueItem(fromRecs);
    return null;
  }, [video, id, related, recData?.data]);

  const effectiveNext = nextInQueue ?? nextRecommended;

  // The bottom rail must not repeat the "related" column above it (or the
  // video being watched), so it is filtered client-side after ranking.
  const recommendationRail = useMemo(() => {
    const relatedIds = new Set((related ?? []).map((r) => r.id));
    return (recData?.data ?? []).filter((r) => r.id !== id && !relatedIds.has(r.id));
  }, [recData?.data, related, id]);

  const effectiveDuration = useMemo(() => {
    if (typeof video?.duration === "number" && video.duration > 0) {
      return video.duration;
    }
    if (typeof video?.filesize === "number" && video.filesize > 0) {
      return Math.max(120, Math.round(video.filesize / 250000));
    }
    return 600; // 10 min fallback for unknown duration
  }, [video?.duration, video?.filesize]);

  const { data: reactions } = useGetReactions(
    { recording_id: id || "", session_id: sessionId },
    { query: { enabled: !!id, queryKey: getGetReactionsQueryKey({ recording_id: id || "", session_id: sessionId }) } },
  );

  usePreloadRecordings(related);
  usePreloadRecordings(recData?.data);

  // Warm the next recording so auto-advance / manual next feels instant.
  useEffect(() => {
    if (!effectiveNext) return;
    void queryClient.prefetchQuery({
      queryKey: getGetRecordingQueryKey(effectiveNext.id),
      queryFn: ({ signal }) => getRecording(effectiveNext.id, { signal }),
    });
  }, [effectiveNext, queryClient]);

  const toggleReaction = useToggleReaction();

  useEffect(() => {
    setCollectionOpen(false);
    setAddedToCol(null);
    setRecPage(1);
    setBookmarked(false);
    bookmarkedRef.current = false;
    setWatchLater(false);
    watchLaterRef.current = false;
    if (!id || !user) return;
    let cancelled = false;
    userApi.getSaved().then((items) => {
      if (cancelled) return;
      const saved = items.some((i) => i.recording_id === id);
      bookmarkedRef.current = saved;
      setBookmarked(saved);
    }).catch(() => {});
    userApi.getWatchLater().then((items) => {
      if (cancelled) return;
      const queued = items.some((i) => i.recording_id === id);
      watchLaterRef.current = queued;
      setWatchLater(queued);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [id, user]);

  useEffect(() => {
    if (recPage > 1 && recSectionRef.current) {
      recSectionRef.current.scrollIntoView({ behavior: "smooth", block: "start" });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recPage]);

  useEffect(() => {
    if (!collectionOpen || !user) return;
    let cancelled = false;
    userApi.getCollections().then((cols) => {
      if (!cancelled) setCloudCollections(cols);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [collectionOpen, user]);

  const getVideoMeta = () => {
    if (!video) return null;
    return {
      id: video.id,
      username: video.username,
      filename: video.filename,
      room_title: video.room_title,
      thumbnail_url: video.thumbnail_url,
      preview_url: video.preview_url,
      resolution: video.resolution,
      timestamp: video.timestamp,
      saved_at: new Date().toISOString(),
    };
  };

  const handleAddToCollection = async (colId: string) => {
    const meta = getVideoMeta();
    if (!meta || !user || addingColId !== null) return;
    setAddingColId(colId);
    try {
      await userApi.addCollectionItem(colId, meta.id, recordingToMeta(meta));
      // Analytics: recording added to an existing collection.
      trackActivity("collection_item_add", { meta: { collection_id: colId, recording_id: meta.id } });
      queryClient.invalidateQueries({ queryKey: ["user", "collections"] });
      queryClient.invalidateQueries({ queryKey: ["public-playlists"] });
      queryClient.invalidateQueries({ queryKey: ["public-playlist-items", colId] });
      setAddedToCol(colId);
      if (colCloseTimerRef.current !== null) window.clearTimeout(colCloseTimerRef.current);
      colCloseTimerRef.current = window.setTimeout(() => {
        setCollectionOpen(false);
        setAddedToCol(null);
        colCloseTimerRef.current = null;
      }, 1200);
    } catch (err) {
      console.error("Failed to add to collection:", err);
    } finally {
      setAddingColId(null);
    }
  };

  const handleCreateAndAdd = async () => {
    if (!newColName.trim() || !user || creatingCol) return;
    const meta = getVideoMeta();
    if (!meta) return;
    setCreatingCol(true);
    try {
      const col = await userApi.createCollection(newColName.trim());
      await userApi.addCollectionItem(col.id, meta.id, recordingToMeta(meta));
      // Analytics: collection created (with a recording added in one action).
      trackActivity("collection_create", { meta: { collection_id: col.id, recording_id: meta.id } });
      queryClient.invalidateQueries({ queryKey: ["user", "collections"] });
      queryClient.invalidateQueries({ queryKey: ["public-playlists"] });
      queryClient.invalidateQueries({ queryKey: ["public-playlist-items", col.id] });
      setCloudCollections((prev) => [{ ...col, item_count: 1 }, ...prev]);
      setAddedToCol(col.id);
      setNewColName("");
      if (colCloseTimerRef.current !== null) window.clearTimeout(colCloseTimerRef.current);
      colCloseTimerRef.current = window.setTimeout(() => {
        setCollectionOpen(false);
        setAddedToCol(null);
        colCloseTimerRef.current = null;
      }, 1200);
    } catch (err) {
      console.error("Failed to create collection and add video:", err);
    } finally {
      setCreatingCol(false);
    }
  };

  useEffect(() => {
    if (!video) return;
    // Always write to localStorage for instant badge feedback,
    // regardless of auth state. Authenticated users also sync to
    // the server for cross-device history.
    addWatchedId(video.id, {
      username: video.username,
      filename: video.filename,
      thumbnail_url: video.thumbnail_url,
    });
    if (user) {
      const meta = {
        id: video.id,
        username: video.username,
        filename: video.filename,
        room_title: video.room_title,
        thumbnail_url: video.thumbnail_url,
        preview_url: video.preview_url,
        sprite_url: video.sprite_url,
        resolution: video.resolution,
        timestamp: video.timestamp,
        saved_at: new Date().toISOString(),
      };
      userApi.addHistory(video.id, recordingToMeta(meta)).catch(() => {});
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [video?.id, user]);

  // â”€â”€â”€ Track view on page load (once per video ID) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  const trackedRef = useRef(new Set<string>());
  useEffect(() => {
    if (!video?.id || trackedRef.current.has(video.id)) return;
    trackedRef.current.add(video.id);
    trackView(video.id);
  }, [video?.id]);

  useEffect(() => {
    if (!video?.thumbnail_url) return;
    const proxiedUrl = proxyUrl(video.thumbnail_url);
    if (!proxiedUrl) return;
    const img = new Image();
    img.fetchPriority = "high";
    img.src = proxiedUrl;
  }, [video?.thumbnail_url]);

  const safeEmbedSource = safeExternalUrl(video?.embed_url);
  // Memoized: a fresh array every render recreated handleSelectServer /
  // handleNextServer (and their consumers) on every hover and state change.
  const servers = useMemo(
    () => deriveServers(video?.embed_url, video?.links),
    [video?.embed_url, video?.links],
  );
  const isSameOriginPlayer = (src: string) => src.startsWith("/api/player");

  // When arriving via ?t=<sec> ("Catch this moment"), automatically prefer our
  // own same-origin /api/player server (e.g. AnonDrop) so exact auto-seek works.
  const autoPickedJumpServerRef = useRef<string | null>(null);
  useEffect(() => {
    if (!jumpToSec || jumpToSec <= 0 || !id || servers.length === 0) return;
    if (autoPickedJumpServerRef.current === `${id}:${jumpToSec}`) return;
    const ownIdx = servers.findIndex((s) => s.type === "iframe" && isSameOriginPlayer(s.src));
    if (ownIdx >= 0) {
      autoPickedJumpServerRef.current = `${id}:${jumpToSec}`;
      setActiveServer(ownIdx);
    }
  }, [jumpToSec, id, servers]);

  const resolvedServerIndex = activeServer >= 0 && activeServer < servers.length ? activeServer : 0;
  const currentServer = servers[resolvedServerIndex];
  const currentServerSupportsAutoSeek = Boolean(currentServer && currentServer.type === "iframe" && isSameOriginPlayer(currentServer.src));
  const currentIframeSrc = useMemo(() => {
    if (!currentServer || currentServer.type !== "iframe" || !jumpToSec || jumpToSec <= 0) {
      return currentServer?.src ?? "";
    }
    // Same-origin /api/player (e.g. AnonDrop) supports ?t=<sec> directly and
    // seeks video.currentTime on loadedmetadata. Third-party cross-origin
    // embeds only receive the hash fragment (#t=N) so tokenized URLs never break.
    if (isSameOriginPlayer(currentServer.src)) {
      const sep = currentServer.src.includes("?") ? "&" : "?";
      const base = currentServer.src.split("#")[0];
      return `${base}${sep}t=${jumpToSec}#t=${jumpToSec}`;
    }
    try {
      const u = new URL(currentServer.src);
      u.hash = `t=${jumpToSec}`;
      return u.toString();
    } catch {
      return `${currentServer.src.split("#")[0]}#t=${jumpToSec}`;
    }
  }, [currentServer, jumpToSec]);

  const handleSelectServer = useCallback((index: number) => {
    setActiveServer(index);
    sessionStorage.setItem("vserver", String(index));
    setPlayerReloadKey((k) => k + 1);
    const target = servers[index];
    if (target) {
      showServerToast(`Switched to Server ${index + 1}: ${target.label}`, 2400);
    }
  }, [servers, showServerToast]);

  const handleNextServer = useCallback(() => {
    if (servers.length <= 1) return;
    const nextIdx = (resolvedServerIndex + 1) % servers.length;
    handleSelectServer(nextIdx);
  }, [servers.length, resolvedServerIndex, handleSelectServer]);

  const handleReloadPlayer = useCallback(() => {
    setPlayerReloadKey((k) => k + 1);
    showServerToast(`Reloading ${currentServer?.label || "Player"}...`, 2000);
  }, [currentServer?.label, showServerToast]);

  // Jump to a timestamp clicked in a comment or comment moment chip. Uses the
  // same ?t=<sec> contract as highlight deep links so the iframe reloads at the
  // requested second; clicking the active timestamp again restarts the seek.
  const handleCommentSeek = useCallback((sec: number) => {
    if (!id) return;
    const target = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
    trackActivity("comment_timecode_seek", {
      meta: { recording_id: id, seconds: String(target) },
    });
    if (target === jumpToSec) {
      setPlayerReloadKey((k) => k + 1);
    } else if (target > 0) {
      setLocation(`/video/${encodeURIComponent(id)}?t=${target}`);
    } else {
      setLocation(`/video/${encodeURIComponent(id)}`);
    }
    const reduceMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    playerRef.current?.scrollIntoView({
      behavior: reduceMotion ? "auto" : "smooth",
      block: "center",
    });
  }, [id, jumpToSec, setLocation]);

  // Arm the "player not loading" hint for iframe sources; reset whenever the
  // source or reload generation changes so a working switch never shows it.
  useEffect(() => {
    if (currentServer?.type !== "iframe") {
      setPlayerSlow(false);
      return;
    }
    setPlayerSlow(false);
    const timer = window.setTimeout(() => setPlayerSlow(true), 10_000);
    return () => window.clearTimeout(timer);
  }, [currentServer?.src, currentServer?.type, playerReloadKey]);

  /**
   * Universal next-video advance:
   * Advances through active playlist queue if present, or continuous autoplay to next recommended video.
   */
  const handleAdvance = useCallback(() => {
    // 1. Active playlist queue
    if (queue && nextInQueue) {
      if (nextInQueue.id === id) {
        trackActivity("queue_advance", { meta: { recording_id: nextInQueue.id } });
        window.scrollTo({ top: 0, behavior: "auto" });
        return;
      }
      sessionStorage.setItem("vauto", nextInQueue.id);
      advanceQueue(queue, id, {
        navigate: (href) => setLocation(href),
        scrollToTop: () => window.scrollTo({ top: 0, behavior: "auto" }),
        track: (event, meta) => trackActivity(event, { meta }),
      });
      return;
    }

    // 2. Continuous Autoplay for standalone recordings
    if (effectiveNext && effectiveNext.id !== id) {
      sessionStorage.setItem("vauto", effectiveNext.id);
      trackActivity("autoplay_advance", { meta: { from_id: id, to_id: effectiveNext.id } });
      setLocation(`/video/${encodeURIComponent(effectiveNext.id)}`);
      window.scrollTo({ top: 0, behavior: "auto" });
    }
  }, [queue, nextInQueue, id, effectiveNext, setLocation]);

  // Handle postMessage events from the active embed reporting ended playback
  useEffect(() => {
    if (!effectiveNext || currentServer?.type !== "iframe" || !currentServer.src) return;
    let allowedOrigin: string | null = null;
    try {
      allowedOrigin = new URL(currentServer.src).origin;
    } catch {
      return;
    }

    const handleMessage = (e: MessageEvent) => {
      if (e.origin !== allowedOrigin) return;
      try {
        let data = e.data;
        if (typeof data === "string") {
          try {
            data = JSON.parse(data);
          } catch {
            if (data === "ended" || data === "video:ended" || data === "player:ended") {
              handleAdvance();
              return;
            }
          }
        }
        if (data && typeof data === "object") {
          const event = (data.event || data.type || data.status || "").toString().toLowerCase();
          if (
            event === "ended" ||
            event === "video_ended" ||
            event === "complete" ||
            event === "finish" ||
            data.state === 0 ||
            (data.event === "onStateChange" && data.info === 0)
          ) {
            handleAdvance();
          }
        }
      } catch {
        // Ignore cross-origin parsing errors
      }
    };

    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [effectiveNext, handleAdvance, currentServer?.src, currentServer?.type]);

  // Count estimated watch time only while the video is active
  // `effectiveDuration` falls back to a filesize-derived estimate when the
  // recording has no duration row. Passing raw `video.duration` here silently
  // dropped that estimate and left watch progress stuck on the 10-minute
  // default for those recordings.
  useWatchProgress({ video, durationSeconds: effectiveDuration, isActive: !!video && currentServer?.type === "iframe" });

  // Prefer the still frame: `sprite_url` is a 16-frame contact sheet and reads
  // as a grid anywhere it is shown at full size. Resolve the proxy URL once
  // instead of calling proxyUrl() three times per render.
  const posterUrl = video?.thumbnail_url || video?.sprite_url;
  const posterProxy = useMemo(() => proxyUrl(posterUrl), [posterUrl]);

  // Public, indexable detail-page metadata. RouteSeoMeta supplies a generic
  // fallback while the recording request is in flight; this upgrade runs as
  // soon as the recording data (or a cached copy) is available.
  const seoConfig = useMemo(() => {
    if (!video) return null;

    const performer = video.username;
    const displayTitle =
      video.room_title && video.room_title !== performer
        ? `${performer}: ${video.room_title}`
        : `${performer} — ${video.filename}`;
    const tags = (video.tags ?? []).filter(Boolean).slice(0, 8);
    const image = absoluteUrl(
      proxyUrl(video.thumbnail_url || video.sprite_url || video.preview_url),
    );
    const canonical = canonicalUrl(`/video/${encodeURIComponent(video.id)}`);
    const description = truncate(
      [
        `Watch ${performer}'s archived adult cam recording${
          video.room_title ? ` “${video.room_title}”` : ""
        } on VAULT.`,
        video.duration ? `Duration ${formatDuration(video.duration)}.` : "",
        video.resolution ? `${video.resolution} quality.` : "",
        video.viewers ? `${video.viewers.toLocaleString()} views.` : "",
        tags.length ? `Tags: ${tags.join(", ")}.` : "",
        "Adults only (18+).",
      ]
        .filter(Boolean)
        .join(" "),
      300,
    );
    const pageTitle = truncate(displayTitle, 68);

    const graph: Record<string, unknown>[] = [
      websiteNode(),
      organizationNode(),
    ];
    if (image) {
      graph.push({
        "@type": "VideoObject",
        "@id": `${canonical}#video`,
        url: canonical,
        name: pageTitle,
        description,
        thumbnailUrl: [image],
        uploadDate: video.timestamp,
        duration: isoDuration(video.duration),
        embedUrl: video.embed_url ?? undefined,
        isFamilyFriendly: false,
        inLanguage: "en",
        keywords: tags.length ? tags.join(", ") : undefined,
        actor: {
          "@type": "Person",
          name: performer,
          url: `${SITE_URL}/performers/${encodeURIComponent(performer)}`,
        },
      });
    }
    graph.push({
      "@type": "WebPage",
      "@id": `${canonical}#webpage`,
      url: canonical,
      name: `${pageTitle} | VAULT`,
      description,
      inLanguage: "en",
      isPartOf: { "@id": `${SITE_URL}/#website` },
      about: image ? { "@id": `${canonical}#video` } : undefined,
      primaryImageOfPage: image ? { "@type": "ImageObject", url: image } : undefined,
    });

    return {
      title: pageTitle,
      description,
      canonical,
      image,
      imageAlt: `${performer} archived adult cam recording on VAULT`,
      type: "video.other" as const,
      jsonLd: { "@context": "https://schema.org", "@graph": graph },
    };
  }, [video]);

  usePageSeo(seoConfig);

  const handleReaction = (type: "like" | "dislike") => {
    if (!id) return;

    // Analytics: reaction toggle (like/dislike).
    trackActivity("reaction", { meta: { recording_id: id, type } });

    const queryKey = getGetReactionsQueryKey({ recording_id: id, session_id: sessionId });

    // Cancel any in-flight refetches so they don't overwrite our optimistic update
    queryClient.cancelQueries({ queryKey });

    // Snapshot previous value for rollback
    const previousReactions = queryClient.getQueryData(queryKey);

    // Optimistic update â€” UI responds instantly
    queryClient.setQueryData(queryKey, (old: unknown) => {
      const current = (old as { likes: number; dislikes: number; user_reaction?: string | null }) ?? { likes: 0, dislikes: 0, user_reaction: null };
      const prevReaction = current.user_reaction;

      if (prevReaction === type) {
        // Toggle off
        return {
          ...current,
          [type === "like" ? "likes" : "dislikes"]: Math.max(0, (current[type === "like" ? "likes" : "dislikes"] ?? 0) - 1),
          user_reaction: null,
        };
      }

      // Toggle on or switch
      const result = { ...current };
      if (prevReaction) {
        result[prevReaction === "like" ? "likes" : "dislikes"] = Math.max(0, (result[prevReaction === "like" ? "likes" : "dislikes"] ?? 0) - 1);
      }
      result[type === "like" ? "likes" : "dislikes"] = (result[type === "like" ? "likes" : "dislikes"] ?? 0) + 1;
      result.user_reaction = type;
      return result;
    });

    toggleReaction.mutate(
      { data: { recording_id: id, type, session_id: sessionId } },
      {
        onSuccess: (data) => {
          // Use the exact server response to avoid race conditions
          queryClient.setQueryData(queryKey, data);
        },
        onError: () => {
          // Rollback on failure
          if (previousReactions) {
            queryClient.setQueryData(queryKey, previousReactions);
          }
        },
      },
    );
  };

  const handleBookmark = async () => {
    if (!video || !user) return;
    const isCurrently = bookmarkedRef.current;
    // Optimistic toggle
    const newState = !isCurrently;
    bookmarkedRef.current = newState;
    setBookmarked(newState);
    try {
      const savedRec = {
        id: video.id,
        username: video.username,
        filename: video.filename,
        room_title: video.room_title,
        thumbnail_url: video.thumbnail_url,
        preview_url: video.preview_url,
        sprite_url: video.sprite_url,
        resolution: video.resolution,
        timestamp: video.timestamp,
        saved_at: new Date().toISOString(),
      };
      if (isCurrently) {
        await userApi.removeSaved(video.id);
      } else {
        await userApi.addSaved(video.id, recordingToMeta(savedRec));
      }
      // Analytics: bookmark add/remove.
      trackActivity("bookmark", { meta: { recording_id: video.id, action: isCurrently ? "remove" : "add" } });
    } catch {
      // Revert optimistic toggle on failure
      bookmarkedRef.current = isCurrently;
      setBookmarked(isCurrently);
    }
  };

  const handleWatchLater = async () => {
    if (!video || !user) return;
    const isCurrently = watchLaterRef.current;
    // Optimistic toggle
    const newState = !isCurrently;
    watchLaterRef.current = newState;
    setWatchLater(newState);
    try {
      const savedRec = {
        id: video.id,
        username: video.username,
        filename: video.filename,
        room_title: video.room_title,
        thumbnail_url: video.thumbnail_url,
        preview_url: video.preview_url,
        sprite_url: video.sprite_url,
        resolution: video.resolution,
        timestamp: video.timestamp,
        saved_at: new Date().toISOString(),
      };
      if (isCurrently) {
        await userApi.removeWatchLater(video.id);
      } else {
        await userApi.addWatchLater(video.id, recordingToMeta(savedRec));
      }
      // Analytics: watch-later add/remove.
      trackActivity("watch_later", { meta: { recording_id: video.id, action: isCurrently ? "remove" : "add" } });
    } catch {
      // Revert optimistic toggle on failure
      watchLaterRef.current = isCurrently;
      setWatchLater(isCurrently);
    }
  };

  const handleShare = async () => {
    const markCopied = () => {
      setCopied(true);
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = window.setTimeout(() => {
        setCopied(false);
        copiedTimerRef.current = null;
      }, 2500);
    };
    try {
      await navigator.clipboard.writeText(window.location.href);
      markCopied();
    } catch {
      // Fallback: select from a temporary textarea for HTTP or denied clipboard
      try {
        const ta = document.createElement("textarea");
        ta.value = window.location.href;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
        markCopied();
      } catch { /* clipboard unavailable */ }
    }
  };

  const handleCopyEmbed = async () => {
    if (!currentServer?.src) return;
    const escapedSrc = currentServer.src
      .replace(/&/g, "&amp;")
      .replace(/"/g, "&quot;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
    const code = `<iframe src="${escapedSrc}" width="960" height="540" frameborder="0" allow="autoplay *; fullscreen *; picture-in-picture *; encrypted-media *" allowfullscreen></iframe>`;
    const markEmbedCopied = () => {
      setEmbedCopied(true);
      if (embedCopiedTimerRef.current !== null) window.clearTimeout(embedCopiedTimerRef.current);
      embedCopiedTimerRef.current = window.setTimeout(() => {
        setEmbedCopied(false);
        embedCopiedTimerRef.current = null;
      }, 2500);
    };
    try {
      await navigator.clipboard.writeText(code);
      markEmbedCopied();
    } catch {
      try {
        const ta = document.createElement("textarea");
        ta.value = code;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
        markEmbedCopied();
      } catch { /* clipboard unavailable */ }
    }
  };



  const totalReactions = (reactions?.likes ?? 0) + (reactions?.dislikes ?? 0);
  const likePercent = totalReactions > 0 ? Math.round(((reactions?.likes ?? 0) / totalReactions) * 100) : null;

  if (isError || (!isLoading && !video)) {
    // A recording can vanish from the archive while it sits in a playback
    // queue â€” offer the next queued item instead of dead-ending.
    const deadNext = queue ? nextQueueItem(queue, id) : null;
    return (
      <Layout>
        <div className="container mx-auto px-4 sm:px-6 py-24 text-center">
          <WarningCircle size={40} weight="duotone" className="text-muted-foreground/40 mx-auto mb-5" />
          <h1 className="text-lg font-bold mb-2">Couldn&apos;t load this recording</h1>
          <p className="text-sm text-muted-foreground mb-6">
            It may have been removed, or there may be a temporary connection issue. Try again.
          </p>
          <div className="mb-6">
            <button
              onClick={() => void retryRecording()}
              className="inline-flex items-center gap-1.5 h-9 px-4 text-xs font-semibold border border-primary/40 text-primary hover:border-primary/70 transition-colors rounded-lg cursor-pointer"
            >
              <ArrowClockwise size={14} weight="bold" />
              Try again
            </button>
          </div>
          {deadNext && (
            <div className="mb-6">
              <button
                onClick={handleAdvance}
                className="inline-flex items-center gap-1.5 h-9 px-4 text-xs font-semibold border border-primary/40 text-primary hover:border-primary/70 transition-colors rounded-lg cursor-pointer"
              >
                <Play size={14} weight="fill" />
                Play next in queue: {deadNext.username}
              </button>
            </div>
          )}
          <a
            href={backBrowseHref}
            onClick={onBackBrowse}
            className="inline-flex items-center gap-1.5 text-sm text-primary hover:underline cursor-pointer"
          >
            <ArrowLeft size={14} weight="bold" /> Back to Browse
          </a>
        </div>
      </Layout>
    );
  }

  return (
    <Layout>
      <div className="container mx-auto px-4 sm:px-6 py-8 max-w-7xl">
        <div className="flex items-center justify-between mb-6">
          <a
            href={backBrowseHref}
            onClick={onBackBrowse}
            className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground hover:text-foreground transition-colors group cursor-pointer"
          >
            <ArrowLeft size={13} weight="bold" className="group-hover:-translate-x-0.5 transition-transform" />
            Browse
          </a>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-[1fr_300px] gap-8">
          {/* Main column */}
          <div className="space-y-4 min-w-0">
            {/* The page had no <h1> at all — the performer name is an <a>, so
                screen readers and crawlers had no heading for the page and the
                descriptive title only existed in <title>. Visually hidden so the
                established layout is untouched. */}
            <h1 className="sr-only">
              {video
                ? video.room_title && video.room_title !== video.username
                  ? `${video.username}: ${video.room_title}`
                  : `${video.username} — ${video.filename}`
                : "Recording"}
            </h1>

            {/* Ad above the player */}
            <AdLeaderboard />

            {/* Direct Embedded Player */}
            {isLoading ? (
              <Skeleton className="w-full aspect-video rounded-2xl" />
            ) : video ? (
              <div className="space-y-2">
                <div
                  ref={playerRef}
                  className="relative w-full bg-black overflow-hidden rounded-2xl border border-border/70 shadow-sm aspect-video"
                >
                  {/* Transient server switch toast */}
                  {serverToast && (
                    <div className="absolute top-4 left-1/2 -translate-x-1/2 z-40 px-3.5 py-1.5 rounded-full bg-black/85 backdrop-blur-md border border-white/20 text-white text-xs font-semibold shadow-2xl pointer-events-none flex items-center gap-2 animate-in fade-in zoom-in-95 duration-150">
                      <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
                      <span>{serverToast}</span>
                    </div>
                  )}

                  {/* Exit Fullscreen control when the wrapper div itself is fullscreen */}
                  {isPlayerFullscreen && (
                    <button
                      type="button"
                      onClick={togglePlayerFullscreen}
                      aria-label="Exit Fullscreen"
                      title="Exit Fullscreen"
                      className="absolute top-3 right-3 z-40 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-black/80 hover:bg-black text-white/90 hover:text-white border border-white/20 text-xs font-semibold shadow-xl backdrop-blur-md transition-colors cursor-pointer"
                    >
                      <ArrowsInSimple size={14} weight="bold" />
                      <span>Exit Fullscreen</span>
                    </button>
                  )}

                  {currentServer?.type === "iframe" ? (
                    <iframe
                      key={`${currentIframeSrc}-${resolvedServerIndex}-${playerReloadKey}`}
                      src={currentIframeSrc}
                      className="w-full h-full border-0"
                      allow="autoplay *; fullscreen *; picture-in-picture *; encrypted-media *; accelerometer *; gyroscope *; display-capture *; screen-wake-lock *; clipboard-write *"
                      allowFullScreen
                      referrerPolicy={iframeReferrerPolicy(currentServer.src)}
                      title={video.room_title || video.filename}
                    />
                  ) : currentServer?.type === "link" ? (
                    <div className="relative w-full h-full flex flex-col items-center justify-center p-6 text-center overflow-hidden bg-black/90 select-none">
                      {posterUrl && (
                        <div
                          className="absolute inset-0 bg-cover bg-center opacity-15 blur-2xl scale-110 pointer-events-none"
                          style={{ backgroundImage: `url("${posterProxy}")` }}
                        />
                      )}
                      <div className="absolute inset-0 bg-radial from-transparent via-black/60 to-black pointer-events-none" />

                      <div className="relative z-10 max-w-md w-full mx-auto p-6 sm:p-8 rounded-2xl bg-neutral-900/85 backdrop-blur-xl border border-white/10 shadow-2xl flex flex-col items-center gap-4 animate-in fade-in zoom-in-95 duration-200">
                        <div className="w-14 h-14 rounded-2xl bg-primary/10 border border-primary/25 flex items-center justify-center text-primary shadow-inner">
                          <MonitorPlay size={30} weight="duotone" />
                        </div>

                        <div className="flex flex-col items-center gap-1.5">
                          <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-primary/10 border border-primary/20 text-[11px] font-semibold text-primary">
                            <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                            <span>{currentServer.label} Dedicated Player</span>
                          </div>
                          <h3 className="text-lg font-bold text-white tracking-tight">
                            {currentServer.label === "AnonMP4"
                              ? "AnonMP4 Secure Playback"
                              : `Launch ${currentServer.label}`}
                          </h3>
                          <p className="text-xs text-white/60 leading-relaxed max-w-xs">
                            {currentServer.label === "AnonMP4"
                              ? "AnonMP4 uses single-session ticket security requiring direct top-level browser access. Launch the dedicated popout player below."
                              : `This mirror requires direct playback on ${currentServer.label} for optimal streaming performance.`}
                          </p>
                        </div>

                        <div className="flex flex-col sm:flex-row items-center gap-2.5 w-full pt-1">
                          <button
                            type="button"
                            onClick={() => {
                              window.open(
                                currentServer.src,
                                "anonmp4_player",
                                "noopener,noreferrer,width=1120,height=680,menubar=no,toolbar=no,location=no,status=no,resizable=yes"
                              );
                            }}
                            className="w-full sm:flex-1 inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-primary hover:bg-primary/90 text-primary-foreground text-xs sm:text-sm font-semibold shadow-lg shadow-primary/20 hover:shadow-primary/30 active:scale-95 transition-all cursor-pointer"
                          >
                            <MonitorPlay size={16} weight="bold" />
                            <span>Launch Popout</span>
                          </button>

                          <a
                            href={currentServer.src}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-white/10 hover:bg-white/15 border border-white/10 text-white/90 text-xs sm:text-sm font-medium transition-colors"
                          >
                            <ArrowSquareOut size={16} weight="bold" />
                            <span>New Tab</span>
                          </a>
                        </div>
                      </div>
                    </div>
                  ) : posterProxy ? (
                    <OptimizedImage
                      src={posterProxy}
                      alt={video.filename}
                      className="w-full h-full object-contain"
                      containerClassName="w-full h-full"
                      width="hero"
                      fallback={
                        <div className="w-full h-full flex items-center justify-center">
                          <FilmStrip size={44} weight="duotone" className="text-muted-foreground/20" />
                        </div>
                      }
                    />
                  ) : (
                    <div className="w-full h-full flex items-center justify-center">
                      <FilmStrip size={44} weight="duotone" className="text-muted-foreground/20" />
                    </div>
                  )}
                </div>

                {/* Highlight timestamp hint when arriving via "Catch this moment" */}
                {jumpToSec > 0 && currentServer?.type === "iframe" && (
                  <div className="flex items-center gap-2 rounded-lg border border-amber-400/30 bg-amber-400/10 px-3 py-1.5 text-[11px] text-amber-200">
                    <Clock size={13} weight="bold" className="shrink-0 text-amber-400" />
                    <span>
                      {currentServerSupportsAutoSeek ? (
                        <>Starting at highlighted moment <strong className="font-mono tabular-nums text-white">{formatDuration(jumpToSec)}</strong>.</>
                      ) : (
                        <>Highlighted moment at <strong className="font-mono tabular-nums text-white">{formatDuration(jumpToSec)}</strong> ({currentServer.label} embeds block external auto-seek — scrub to this time).</>
                      )}
                    </span>
                  </div>
                )}

                {/* Free engagement sparkline + clickable Top Moments pills */}
                {id && (video as { filename?: string | null })?.filename && (
                  <EngagementHeatmap
                    filename={(video as { filename?: string | null }).filename}
                    durationSec={video?.duration ?? null}
                    activeSec={jumpToSec}
                    highlightStartSec={jumpToSec > 0 ? jumpToSec : null}
                    onJump={(sec) => setLocation(`/video/${encodeURIComponent(id)}${sec > 0 ? `?t=${sec}` : ""}`)}
                  />
                )}

                {/* Recovery hint for a slow / blocked / dead embed */}
                {playerSlow && currentServer?.type === "iframe" && (
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-border/50 bg-secondary/60 px-3 py-1.5 text-[11px] text-muted-foreground">
                    <Info size={12} weight="bold" className="shrink-0 text-muted-foreground/70" />
                    <span className="font-medium text-foreground/80">Player not loading?</span>
                    <button
                      type="button"
                      onClick={handleReloadPlayer}
                      className="font-medium text-primary hover:underline cursor-pointer"
                    >
                      Reload
                    </button>
                    {servers.length > 1 && (
                      <>
                        <span className="text-border">·</span>
                        <button
                          type="button"
                          onClick={handleNextServer}
                          className="font-medium text-primary hover:underline cursor-pointer"
                        >
                          Try {servers[(resolvedServerIndex + 1) % servers.length]?.label}
                        </button>
                      </>
                    )}
                  </div>
                )}

                {/* Source Selector & Quick Actions */}
                <div className="flex items-center justify-between gap-2 pt-1 text-xs text-muted-foreground flex-wrap">
                  {servers.length > 1 ? (
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="font-medium text-foreground/80">Source:</span>
                      {servers.map((s, i) => (
                        <button
                          key={i}
                          onClick={() => handleSelectServer(i)}
                          aria-pressed={resolvedServerIndex === i}
                          className={cn(
                            "px-2.5 py-1 rounded-lg text-xs font-medium transition-colors cursor-pointer",
                            resolvedServerIndex === i
                              ? "bg-primary text-primary-foreground font-semibold shadow-xs"
                              : "bg-secondary/70 text-muted-foreground hover:text-foreground hover:bg-secondary"
                          )}
                        >
                          {s.label}
                        </button>
                      ))}
                    </div>
                  ) : <div />}

                  {currentServer?.type === "iframe" && canFullscreen && (
                    <div className="flex items-center gap-1.5 ml-auto">
                      <button
                        type="button"
                        onClick={togglePlayerFullscreen}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium bg-secondary/60 hover:bg-secondary text-muted-foreground hover:text-foreground border border-border/40 transition-colors cursor-pointer"
                        title={isPlayerFullscreen ? "Exit Fullscreen" : "Toggle Fullscreen"}
                      >
                        {isPlayerFullscreen ? (
                          <>
                            <ArrowsInSimple size={13} weight="bold" />
                            <span>Exit Fullscreen</span>
                          </>
                        ) : (
                          <>
                            <ArrowsOutSimple size={13} weight="bold" />
                            <span>Fullscreen</span>
                          </>
                        )}
                      </button>
                    </div>
                  )}
                </div>
              </div>
            ) : null}

            {/* Queue â€” up-next strip (seeded from Playlists / Collections / Watch Later) */}
            {queue && queueIndex >= 0 && (
              <QueueBar queue={queue} index={queueIndex} />
            )}

            {/* Performer Channel Strip & Action Hub */}
            {isLoading ? (
              <div className="p-4 sm:p-5 rounded-2xl bg-neutral-900/60 border border-white/[0.06] backdrop-blur-md shadow-sm space-y-3">
                <div className="flex items-center gap-3">
                  <Skeleton className="w-12 h-12 rounded-full" />
                  <div className="space-y-1.5 flex-1">
                    <Skeleton className="h-5 w-48" />
                    <Skeleton className="h-3 w-32" />
                  </div>
                </div>
              </div>
            ) : video ? (
              <div className="space-y-4">
                {/* Unified Channel & Action Strip */}
                <div className="p-4 sm:p-5 rounded-2xl bg-neutral-900/70 border border-white/[0.08] backdrop-blur-md shadow-sm space-y-4">
                  <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
                    {/* Performer Profile Identity & Follow Button */}
                    <div className="flex items-center gap-3 min-w-0">
                      <Link href={`/performers/${encodeURIComponent(video.username)}`} className="relative shrink-0 group/avatar">
                        <div className="w-12 h-12 rounded-full overflow-hidden bg-neutral-800 border-2 border-white/10 group-hover/avatar:border-primary/60 transition-colors flex items-center justify-center">
                          {proxyUrl(video.thumbnail_url) ? (
                            <OptimizedImage
                              src={proxyUrl(video.thumbnail_url)!}
                              alt={video.username}
                              className="w-full h-full object-cover"
                              containerClassName="w-full h-full"
                              width="avatar"
                            />
                          ) : (
                            <UserCircle size={32} weight="duotone" className="text-white/40" />
                          )}
                        </div>
                        <span className="absolute bottom-0 right-0 w-3.5 h-3.5 rounded-full bg-emerald-500 border-2 border-neutral-900" title="Archived Performer" />
                      </Link>

                      <div className="min-w-0 flex flex-col">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <Link
                            href={`/performers/${encodeURIComponent(video.username)}`}
                            className="text-lg sm:text-xl font-bold tracking-tight text-white hover:text-primary transition-colors truncate"
                          >
                            {video.username}
                          </Link>
                          <span title="Verified recording archive" className="inline-flex items-center"><CheckCircle size={15} weight="fill" className="text-primary shrink-0" /></span>
                          <PlatformBadge recording={video} variant="simple" className="text-xs text-white/60" />
                        </div>

                        {/* Telemetry line */}
                        <div className="flex items-center gap-1.5 text-xs text-white/50 flex-wrap">
                          {video.timestamp && !Number.isNaN(new Date(video.timestamp).getTime()) && (
                            <span className="tabular-nums">{new Date(video.timestamp).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' })}</span>
                          )}
                          {video.viewers != null && video.viewers > 0 && (
                            <>
                              <span className="text-white/20">•</span>
                              <span className="tabular-nums">{video.viewers.toLocaleString()} views</span>
                            </>
                          )}
                          {video.duration != null && video.duration > 0 && (
                            <>
                              <span className="text-white/20">•</span>
                              <span className="tabular-nums font-mono">{formatDuration(video.duration)}</span>
                            </>
                          )}
                        </div>
                      </div>

                      {/* Follow Button */}
                      <button
                        onClick={handleToggleFollow}
                        disabled={followMutation.isPending || unfollowMutation.isPending}
                        className={cn(
                          "ml-2 sm:ml-4 inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-semibold transition-all cursor-pointer shrink-0 active:scale-95",
                          user && isFollowing
                            ? "bg-white/10 hover:bg-white/15 text-white/90 border border-white/15"
                            : "bg-primary hover:bg-primary/90 text-primary-foreground shadow-sm shadow-primary/20"
                        )}
                        title={user && isFollowing ? "Unfollow performer" : "Follow performer for updates"}
                      >
                        <Heart size={14} weight={user && isFollowing ? "fill" : "bold"} className={user && isFollowing ? "text-rose-400" : ""} />
                        <span>{!user ? "Follow" : isFollowing ? "Following" : "Follow"}</span>
                      </button>
                    </div>

                    {/* Grouped Actions: Segmented Like/Dislike + Save + Queue + Share + More */}
                    <div className="flex items-center gap-2 flex-wrap md:ml-auto">
                      {/* Segmented Like / Dislike Control */}
                      <div className="inline-flex items-center rounded-xl bg-black/40 border border-white/10 p-0.5 shadow-xs">
                        <button
                          onClick={() => handleReaction("like")}
                          className={cn(
                            "inline-flex items-center gap-1.5 h-8 px-3 rounded-lg text-xs font-medium transition-colors cursor-pointer",
                            reactions?.user_reaction === "like"
                              ? "text-primary bg-primary/15 font-semibold"
                              : "text-white/70 hover:text-white hover:bg-white/5"
                          )}
                          title="Like recording"
                          aria-label="Like"
                        >
                          <ThumbsUp size={15} weight={reactions?.user_reaction === "like" ? "fill" : "regular"} />
                          {reactions?.likes != null && reactions.likes > 0 && (
                            <span className="tabular-nums font-mono text-[11px]">{reactions.likes.toLocaleString()}</span>
                          )}
                        </button>

                        <div className="w-px h-4 bg-white/10" />

                        <button
                          onClick={() => handleReaction("dislike")}
                          className={cn(
                            "inline-flex items-center gap-1.5 h-8 px-2.5 rounded-lg text-xs font-medium transition-colors cursor-pointer",
                            reactions?.user_reaction === "dislike"
                              ? "text-rose-400 bg-rose-500/15 font-semibold"
                              : "text-white/70 hover:text-white hover:bg-white/5"
                          )}
                          title="Dislike recording"
                          aria-label="Dislike"
                        >
                          <ThumbsDown size={15} weight={reactions?.user_reaction === "dislike" ? "fill" : "regular"} />
                        </button>
                      </div>

                      {/* Save / Bookmark Button */}
                      {user && (
                        <button
                          onClick={handleBookmark}
                          className={cn(
                            "inline-flex items-center gap-1.5 h-8 px-3 rounded-xl border text-xs font-medium transition-all cursor-pointer",
                            bookmarked
                              ? "bg-amber-400/10 border-amber-400/40 text-amber-300 font-semibold"
                              : "bg-black/40 border-white/10 text-white/70 hover:text-white hover:border-white/20"
                          )}
                          title={bookmarked ? "Remove bookmark" : "Save to bookmarks"}
                        >
                          <BookmarkSimple size={15} weight={bookmarked ? "fill" : "regular"} />
                          <span>{bookmarked ? "Saved" : "Save"}</span>
                        </button>
                      )}

                      {/* Watch Later Queue Button */}
                      {user && (
                        <button
                          onClick={handleWatchLater}
                          className={cn(
                            "inline-flex items-center gap-1.5 h-8 px-3 rounded-xl border text-xs font-medium transition-all cursor-pointer",
                            watchLater
                              ? "bg-sky-400/10 border-sky-400/40 text-sky-300 font-semibold"
                              : "bg-black/40 border-white/10 text-white/70 hover:text-white hover:border-white/20"
                          )}
                          title={watchLater ? "Remove from Watch Later" : "Add to Watch Later"}
                        >
                          <Clock size={15} weight={watchLater ? "fill" : "regular"} />
                          <span>{watchLater ? "Queued" : "Watch Later"}</span>
                        </button>
                      )}

                      {/* User Clip Button */}
                      {user && id && (
                        <ClipMaker
                          recordingId={id}
                          durationSec={video.duration ?? null}
                          initialStartSec={jumpToSec}
                        />
                      )}

                      {/* Share Button */}
                      <button
                        onClick={handleShare}
                        className="inline-flex items-center gap-1.5 h-8 px-3 rounded-xl bg-black/40 border border-white/10 text-white/70 hover:text-white hover:border-white/20 text-xs font-medium transition-all cursor-pointer"
                        title="Share recording link"
                      >
                        {copied ? (
                          <>
                            <Check size={14} weight="bold" className="text-emerald-400" />
                            <span className="text-emerald-400">Copied</span>
                          </>
                        ) : (
                          <>
                            <ShareNetwork size={15} weight="regular" />
                            <span>Share</span>
                          </>
                        )}
                      </button>

                      {/* Embed Code Button (for in-page iframe player) */}
                      {currentServer?.src && currentServer.type === "iframe" && (
                        <button
                          onClick={handleCopyEmbed}
                          className="inline-flex items-center gap-1.5 h-8 px-3 rounded-xl bg-black/40 border border-white/10 text-white/70 hover:text-white hover:border-white/20 text-xs font-medium transition-all cursor-pointer"
                          title="Copy iframe embed code"
                        >
                          {embedCopied ? (
                            <>
                              <Check size={14} weight="bold" className="text-emerald-400" />
                              <span className="text-emerald-400">Copied</span>
                            </>
                          ) : (
                            <>
                              <Code size={15} weight="bold" />
                              <span>Embed</span>
                            </>
                          )}
                        </button>
                      )}

                      {/* Collection Dropdown */}
                      {user && (
                        <div ref={collectionRef} className="relative">
                          <button
                            onClick={() => setCollectionOpen((v) => !v)}
                            className="inline-flex items-center gap-1.5 h-8 px-3 rounded-xl bg-black/40 border border-white/10 text-white/70 hover:text-white hover:border-white/20 text-xs font-medium transition-all cursor-pointer"
                          >
                            <FolderSimplePlus size={15} weight="regular" />
                            <span>Collection</span>
                            <CaretDown size={11} weight="bold" className={cn("transition-transform", collectionOpen && "rotate-180")} />
                          </button>
                          {collectionOpen && (
                            <div className="absolute right-0 top-full mt-1.5 z-50 w-56 rounded-xl bg-neutral-900 border border-white/15 p-1.5 shadow-2xl overflow-hidden animate-in fade-in zoom-in-95 duration-150">
                              <div className="p-1.5 border-b border-white/10">
                                <div className="flex gap-1">
                                  <input
                                    autoFocus
                                    type="text"
                                    aria-label="New collection name"
                                    placeholder="New collection…"
                                    value={newColName}
                                    onChange={(e) => setNewColName(e.target.value)}
                                    onKeyDown={(e) => { if (e.key === "Enter") handleCreateAndAdd(); }}
                                    maxLength={60}
                                    className="flex-1 h-7 bg-black/50 border border-white/10 focus:border-primary/50 rounded-lg px-2 text-xs text-white outline-none"
                                  />
                                  <button
                                    onClick={handleCreateAndAdd}
                                    disabled={!newColName.trim() || creatingCol}
                                    className="w-7 h-7 flex items-center justify-center bg-primary text-primary-foreground rounded-lg disabled:opacity-40 hover:bg-primary/90 transition-opacity cursor-pointer shrink-0"
                                    title="Create and add"
                                  >
                                    <Plus size={13} weight="bold" />
                                  </button>
                                </div>
                              </div>
                              {cloudCollections.length === 0 ? (
                                <div className="px-3 py-4 text-center">
                                  <p className="text-[11px] text-white/60">No collections yet.</p>
                                  <p className="text-[11px] text-white/40">Create one above.</p>
                                </div>
                              ) : (
                                <div className="max-h-48 overflow-y-auto">
                                  {cloudCollections.map((col) => (
                                    <button
                                      key={col.id}
                                      onClick={() => handleAddToCollection(col.id)}
                                      disabled={addingColId !== null}
                                      className="w-full text-left px-3 py-2 text-xs flex items-center gap-2 rounded-lg text-white/80 hover:text-white hover:bg-white/10 transition-colors disabled:opacity-50 cursor-pointer"
                                    >
                                      {addedToCol === col.id ? (
                                        <Check size={13} weight="bold" className="text-emerald-400 shrink-0" />
                                      ) : (
                                        <Playlist size={14} weight="regular" className="text-white/40 shrink-0" />
                                      )}
                                      <span className="truncate">{col.name}</span>
                                      <span className="ml-auto text-[10px] text-white/40 shrink-0 tabular-nums">
                                        {col.item_count ?? 0}
                                      </span>
                                    </button>
                                  ))}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      )}

                      {/* Source Direct Download Link */}
                      {safeEmbedSource && (
                        <a
                          href={safeEmbedSource}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1.5 h-8 px-3 rounded-xl bg-black/40 border border-white/10 text-white/70 hover:text-white hover:border-white/20 text-xs font-medium transition-all"
                        >
                          <DownloadSimple size={15} weight="regular" />
                          <span>Source</span>
                        </a>
                      )}
                    </div>
                  </div>

                  {/* Optional Room Topic */}
                  {video.room_title && video.room_title !== video.username && (
                    <p className="text-xs text-white/60 italic leading-relaxed pt-2 border-t border-white/[0.06]">
                      {video.room_title}
                    </p>
                  )}
                </div>
            {/* Tags */}
                {video.tags && video.tags.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {video.tags.map((tag) => (
                      <Link key={tag} href={`/browse?tags=${encodeURIComponent(tag)}`}>
                        <span className="inline-block px-2.5 py-1 text-[11px] border border-border/50 text-muted-foreground hover:border-primary/50 hover:text-primary hover:bg-primary/5 transition-all cursor-pointer rounded-lg">
                          {tag}
                        </span>
                      </Link>
                    ))}
                  </div>
                )}

                {/* Like ratio bar */}
                {likePercent !== null && totalReactions > 0 && (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-[10px] text-muted-foreground/50">
                      <span>{likePercent}% liked</span>
                      <span>{totalReactions.toLocaleString()} ratings</span>
                    </div>
                    <div className="h-1 bg-secondary rounded-full overflow-hidden">
                      <div
                        className="h-full bg-primary rounded-full transition-all duration-500"
                        style={{ width: `${likePercent}%` }}
                      />
                    </div>
                  </div>
                )}

                {/* Sign-in prompt for unauthenticated users */}
                {!user && (
                  <div className="flex items-center gap-2 p-3 border border-border/40 rounded-lg bg-secondary">
                    <SignIn size={16} weight="regular" className="text-muted-foreground/60" />
                    <p className="text-xs text-muted-foreground/60">
                      <Link href="/login" className="text-primary hover:underline font-medium">Sign in</Link> to like, save, add to collections, or create clips
                    </p>
                  </div>
                )}

                {video.gender && (
                  <div className="text-xs text-muted-foreground/60 pt-1">
                    <Link
                      href={`/browse?gender=${encodeURIComponent(video.gender)}`}
                      className="hover:text-muted-foreground transition-colors capitalize"
                    >
                      Browse {video.gender} recordings →
                    </Link>
                  </div>
                )}

                {/* In-content ad above comments — full-width 300×100 row */}
                <AdBanner file="rect-300x100" fluid />

                {/* Comments */}
                <div className="pt-4 border-t border-border/30">
                  <CommentSection
                    recordingId={id || ""}
                    durationSec={video?.duration ?? null}
                    onSeek={handleCommentSeek}
                  />
                </div>
              </div>
            ) : null}
          </div>

          {/* â”€â”€â”€ Sidebar â€” Related â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ */}
          <div className="space-y-4">
            {/* Sidebar ads â€” 300Ã—250 medium rect + 300Ã—600 half page (lg+) */}
            <AdBanner file="medium-rect-300x250" />
            <AdBanner file="half-page-300x600" breakpoint="lg" />

            <div className="flex items-center justify-between">
              <h2 className="text-xs font-semibold text-foreground">
                More from {video?.username ?? "this performer"}
              </h2>
            </div>

            {samePerformerLoading ? (
              <div className="space-y-4">
                {Array.from({ length: 6 }).map((_, i) => (
                  <div key={i} className="flex gap-3">
                    <Skeleton className="w-28 aspect-video shrink-0 rounded-lg" />
                    <div className="flex-1 space-y-1.5 pt-0.5">
                      <Skeleton className="h-3 w-full" />
                      <Skeleton className="h-3 w-2/3" />
                    </div>
                  </div>
                ))}
              </div>
            ) : samePerformer && samePerformer.filter((r) => r.id !== id).length > 0 ? (
              <div className="space-y-3">
                {samePerformer
                  .filter((r) => r.id !== id)
                  .map((rec, i) => (
                    <Link key={rec.id} href={`/video/${encodeURIComponent(rec.id)}`} className="group flex gap-3 rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-background">
                      <div className="w-28 aspect-video shrink-0 overflow-hidden bg-secondary rounded-lg border border-border/40 relative">
                        {proxyUrl(rec.thumbnail_url) ? (
                          <OptimizedImage
                            src={proxyUrl(rec.thumbnail_url)!}
                            alt={rec.username}
                            fetchPriority={i < 2 ? "high" : undefined}
                            width="thumb"
                            className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-500"
                            containerClassName="w-full h-full"
                            fallback={
                              <div className="w-full h-full flex items-center justify-center">
                                <FilmStrip size={16} weight="duotone" className="text-muted-foreground/30" />
                              </div>
                            }
                          />
                        ) : (
                          <div className="w-full h-full flex items-center justify-center">
                            <FilmStrip size={16} weight="duotone" className="text-muted-foreground/30" />
                          </div>
                        )}
                        {recentlyWatched.has(rec.id) && (
                          <div className="absolute top-1 right-1 z-10 flex items-center gap-0.5 bg-black/60 backdrop-blur-md ring-1 ring-white/10 px-1 py-0.5 rounded-md pointer-events-none">
                            <CheckCircle size={9} weight="fill" className="text-emerald-400" />
                            <span className="text-[7px] font-semibold text-emerald-300 uppercase tracking-wider">Watched</span>
                          </div>
                        )}
                        <div className="absolute inset-0 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity bg-black/20">
                          <Play className="w-4 h-4 text-white fill-white" />
                        </div>
                      </div>
                      <div className="flex-1 min-w-0 flex flex-col justify-center gap-0.5">
                        <p className="text-[11px] font-semibold text-primary/80 group-hover:text-primary transition-colors truncate">
                          {rec.username}
                        </p>
                        <p className="text-[10px] text-muted-foreground/50">
                          {formatRelativeTime(rec.timestamp)}
                        </p>
                        {rec.resolution && (
                          <p className="text-[10px] text-muted-foreground/40">{rec.resolution}</p>
                        )}
                      </div>
                    </Link>
                  ))}

                {video?.username && (
                  <Link
                    href={`/performers/${encodeURIComponent(video.username)}`}
                    className="block pt-2 text-[11px] text-primary/70 hover:text-primary transition-colors"
                  >
                    All recordings by {video.username} →
                  </Link>
                )}
              </div>
            ) : (
              <p className="text-xs text-muted-foreground/40">No related recordings found.</p>
            )}
          </div>
        </div>

        {/* â”€â”€â”€ Bottom Recommendations â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ */}
        {!isLoading ? (
          <div ref={recSectionRef} className="mt-10 space-y-5">
            <div className="flex flex-col gap-1">
              <h2 className="text-sm font-semibold text-foreground">
                Recommendations
              </h2>
              <p className="text-[11px] text-muted-foreground/60">
                {user ? "Ranked by similarity, freshness and quality" : "More like this"}
              </p>
            </div>

            {recLoading ? (
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-3">
                {Array.from({ length: 12 }).map((_, i) => (
                  <div key={i} className="space-y-2">
                    <Skeleton className="w-full aspect-video rounded-lg" />
                    <Skeleton className="h-3 w-3/4" />
                    <Skeleton className="h-2 w-1/2" />
                  </div>
                ))}
              </div>
            ) : recError ? (
              <p className="text-xs text-destructive/60">Could not load recommendations.</p>
            ) : recData && (recommendationRail.length > 0 || recData.totalPages > 1) ? (
              <>
                {recommendationRail.length > 0 ? (
                  <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-3">
                    {recommendationRail.map((rec) => (
                      <VideoCard key={rec.id} recording={rec} isWatched={recentlyWatched.has(rec.id)} showAdd />
                    ))}
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground/40">All items on this page are shown above.</p>
                )}

                {recData.totalPages > 1 && (
                  <div className="flex items-center justify-center gap-1.5 pt-3 flex-wrap">
                    <button
                      onClick={() => setRecPage((p) => Math.max(1, p - 1))}
                      disabled={recData.page <= 1 || recFetching}
                      aria-label="Previous page"
                      className="inline-flex items-center justify-center w-8 h-8 text-xs rounded-lg border border-border/50 text-muted-foreground hover:border-border hover:text-foreground transition-all disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      <CaretLeft size={14} />
                    </button>

                    {Array.from({ length: recData.totalPages }, (_, i) => i + 1).map((p) => {
                      const isCurrent = p === recData.page;
                      const isEdge =
                        p === 1 || p === recData.totalPages || Math.abs(p - recData.page) <= 1;
                      if (!isEdge && p > 1 && p < recData.totalPages) {
                        // collapse middle gaps with a single ellipsis
                        if (p === recData.page - 2 || p === recData.page + 2) {
                          return (
                            <span key={p} className="px-1 text-[10px] text-muted-foreground/40">
                              …
                            </span>
                          );
                        }
                        return null;
                      }
                      return (
                        <button
                          key={p}
                          onClick={() => setRecPage(p)}
                          disabled={recFetching}
                          className={`inline-flex items-center justify-center min-w-8 h-8 px-2 text-xs rounded-lg border transition-all disabled:cursor-not-allowed ${
                            isCurrent
                              ? "border-primary/60 text-primary bg-primary/5 font-semibold"
                              : "border-border/50 text-muted-foreground hover:border-border hover:text-foreground"
                          }`}
                        >
                          {p}
                        </button>
                      );
                    })}

                    <button
                      onClick={() => setRecPage((p) => Math.min(recData.totalPages, p + 1))}
                      disabled={recData.page >= recData.totalPages || recFetching}
                      aria-label="Next page"
                      className="inline-flex items-center justify-center w-8 h-8 text-xs rounded-lg border border-border/50 text-muted-foreground hover:border-border hover:text-foreground transition-all disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      <CaretRight size={14} />
                    </button>
                  </div>
                )}
              </>
            ) : (
              <p className="text-xs text-muted-foreground/40">No recommendations available.</p>
            )}
          </div>
        ) : null}
      </div>
    </Layout>
  );
}

// asset-cache-bust: 2026-11-25T2 (poisoned /assets/* immutable entries)

if (typeof window !== "undefined") { (window as unknown as { __chunkBuilds?: Record<string, number> }).__chunkBuilds = { b2: 1 }; }
