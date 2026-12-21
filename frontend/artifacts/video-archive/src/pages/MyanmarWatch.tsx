import { useRef, useState, useEffect, useCallback, useMemo } from "react";
import { useParams, Link, useLocation } from "wouter";
import { getSavedFeedUrl, handleSmartBack } from "@/lib/pagination-progress";
import { Layout } from "@/components/Layout";
import { VideoPlayer } from "@/components/VideoPlayer";
import { PlayerFrame } from "@/components/PlayerFrame";
import { copyText } from "@/lib/clipboard";
import { buildEdgePlayerUrl } from "@/lib/video-source";
import {
  useMyanmarVideoById,
  useMyanmarRelatedVideos,
  isMyanmarSite,
  type MyanmarSite,
} from "@/hooks/useMyanmarVideos";
import { MyanmarCard } from "@/components/MyanmarCard";
import { getSupabase } from "@/lib/supabase";
import {
  ArrowLeft,
  Clock,
  Eye,
  Tag as TagIcon,
  ShareNetwork,
  DownloadSimple,
  Check,
  FilmStrip,
  WarningCircle,
  Sparkle,
  BookmarkSimple,
  LinkSimple,
  ArrowClockwise,
  MonitorPlay,
  Play
} from "@phosphor-icons/react";

/**
 * Returns the expiry timestamp (ms) of a presigned AWS/Cloudflare R2 URL, or null.
 */
function presignedExpiryMs(url: string | null | undefined): number | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    const amzDate = u.searchParams.get("X-Amz-Date");
    const amzExpires = u.searchParams.get("X-Amz-Expires");
    if (amzDate && amzExpires) {
      const year = parseInt(amzDate.slice(0, 4), 10);
      const month = parseInt(amzDate.slice(4, 6), 10) - 1;
      const day = parseInt(amzDate.slice(6, 8), 10);
      const hour = parseInt(amzDate.slice(9, 11), 10);
      const min = parseInt(amzDate.slice(11, 13), 10);
      const sec = parseInt(amzDate.slice(13, 15), 10);
      const signedTime = Date.UTC(year, month, day, hour, min, sec);
      return signedTime + parseInt(amzExpires, 10) * 1000;
    }
  } catch {}
  return null;
}

/**
 * Checks if a presigned AWS/Cloudflare R2 URL has expired based on query parameters.
 */
function isUrlExpired(url: string | null | undefined): boolean {
  const expiresAt = presignedExpiryMs(url);
  if (expiresAt === null) return !url;
  // 2-minute safety window
  return Date.now() > expiresAt - 120_000;
}

export default function MyanmarWatch() {
  const { site: routeSite, id } = useParams<{ site?: string; id: string }>();
  const activeSite: MyanmarSite = isMyanmarSite(routeSite) ? routeSite : "buumal";
  const feedBasePath = activeSite === "buumal" ? "/myanmar" : `/myanmar/${activeSite}`;
  const feedKey = `myanmar_${activeSite}`;
  const [, setLocation] = useLocation();
  const backHref = useMemo(() => getSavedFeedUrl(feedKey, feedBasePath), [feedKey, feedBasePath]);
  const handleBack = useCallback((e?: React.MouseEvent) => {
    if (e && (e.metaKey || e.ctrlKey || e.shiftKey)) return;
    if (e) e.preventDefault();
    handleSmartBack(feedBasePath, feedKey, setLocation);
  }, [feedBasePath, feedKey, setLocation]);
  const isSamusar = activeSite === "samusar";
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const failedStreamsRef = useRef<Set<string>>(new Set());

  const [copied, setCopied] = useState(false);
  const [copiedStream, setCopiedStream] = useState(false);
  const [isSaved, setIsSaved] = useState(false);

  // Stream Resolution & Player States
  const [streamUrl, setStreamUrl] = useState<string | null>(null);
  const [isResolving, setIsResolving] = useState(false);
  const [streamError, setStreamError] = useState(false);
  const [useIframePlayer, setUseIframePlayer] = useState(false);
  const [playerKey, setPlayerKey] = useState(0);
  const [retryNonce, setRetryNonce] = useState(0);

  const { data: video, isLoading, error } = useMyanmarVideoById(id, activeSite);
  const { data: relatedVideos, isLoading: relatedLoading } = useMyanmarRelatedVideos(id, video, 8, activeSite);

  // Fetch or re-resolve a fresh MP4 stream.
  // BuuMal's Cloudflare bot challenge blocks Cloudflare Worker egress, so we first
  // ask the database host to resolve the page (it is not challenged) through the
  // scraper_resolve_myanmar_stream_by_id RPC, then fall back to the worker resolver.
  const resolveFreshStream = useCallback(async (force = false) => {
    if (!video) return;

    // Samusar streams are IP-bound to the client and reject Worker proxies with 403;
    // render the official /embed/{id} inside a sandboxed iframe (allow-scripts allow-same-origin)
    // so the browser plays directly with its own IP and without top-level redirects.
    if (isSamusar) {
      setStreamUrl(null);
      setUseIframePlayer(true);
      setStreamError(false);
      setIsResolving(false);
      return;
    }

    const candidateUrl = video.full_video_url;

    // If candidate URL is already fresh and not forced, use it directly
    if (!force && candidateUrl && !isUrlExpired(candidateUrl)) {
      setStreamUrl(candidateUrl);
      setStreamError(false);
      setIsResolving(false);
      return;
    }

    setIsResolving(true);
    setStreamError(false);

    // 1) Database-side resolver for BuuMal (bypasses Cloudflare bot challenge)
    if (video.source_post_id) {
      try {
        const sb = await getSupabase();
        const { data, error: rpcError } = await sb.rpc("scraper_resolve_myanmar_stream_by_id", {
          p_post_id: video.source_post_id,
        });
        if (!rpcError && typeof data === "string" && data.startsWith("http")) {
          setStreamUrl(data);
          setIsResolving(false);
          return;
        }
        if (rpcError) {
          console.warn("[MyanmarWatch] DB stream resolver failed:", rpcError.message);
        }
      } catch (err) {
        console.warn("[MyanmarWatch] DB stream resolver error:", err);
      }
    }

    // 2) Edge worker resolver (covers legacy BuuMal records)
    if (video.detail_url) {
      try {
        const res = await fetch(`/api/player?url=${encodeURIComponent(video.detail_url)}&format=json`);
        if (!res.ok) throw new Error(`Resolver status ${res.status}`);
        const data = await res.json();
        if (data && data.streamUrl) {
          setStreamUrl(data.streamUrl);
          setStreamError(false);
          setIsResolving(false);
          return;
        }
      } catch (err) {
        console.warn("[MyanmarWatch] Failed to resolve fresh stream:", err);
      }
    }

    // 3) Fall back to a still-valid stored URL, otherwise the clean embed.
    if (candidateUrl && !isUrlExpired(candidateUrl)) {
      setStreamUrl(candidateUrl);
      setIsResolving(false);
    } else if (video.detail_url) {
      setUseIframePlayer(true);
      setIsResolving(false);
    } else {
      setStreamError(true);
      setIsResolving(false);
    }
  }, [video, isSamusar]);

  // Trigger stream resolution whenever video data changes or playerKey increments
  useEffect(() => {
    failedStreamsRef.current = new Set();
    setUseIframePlayer(false);
    resolveFreshStream(false);
  }, [video?.id, playerKey, resolveFreshStream]);

  // Video error recovery handler: retry with a freshly resolved URL, but stop
  // after a couple of attempts so a dead stream cannot loop forever.
  const handleVideoError = () => {
    console.warn("[MyanmarWatch] Native video error, resolving fresh stream...");
    if (streamUrl) failedStreamsRef.current.add(streamUrl);

    if (failedStreamsRef.current.size >= 3 || isResolving) {
      if (video?.detail_url) setUseIframePlayer(true);
      else setStreamError(true);
      return;
    }

    // Force a remount even if the resolver hands back the same signed URL.
    setRetryNonce((n) => n + 1);
    resolveFreshStream(true);
  };

  // Check saved state from localStorage
  useEffect(() => {
    if (!id) return;
    try {
      const raw = localStorage.getItem("chuglii_saved_myanmar");
      const list: string[] = raw ? JSON.parse(raw) : [];
      setIsSaved(list.includes(id));
    } catch {
      setIsSaved(false);
    }
  }, [id]);

  // SEO & OpenGraph Document Meta Tags
  useEffect(() => {
    if (!video) return;
    const prevTitle = document.title;
    document.title = `${video.title} - Myanmar Video Archive`;

    const setMeta = (name: string, content: string, isProp = false) => {
      let el = document.querySelector(isProp ? `meta[property="${name}"]` : `meta[name="${name}"]`);
      if (!el) {
        el = document.createElement("meta");
        if (isProp) el.setAttribute("property", name);
        else el.setAttribute("name", name);
        document.head.appendChild(el);
      }
      el.setAttribute("content", content);
    };

    setMeta("description", `Watch ${video.title} on Chuglii. High quality Myanmar leaks & private video archives.`);
    setMeta("og:title", `${video.title} | Myanmar Video`, true);
    setMeta("og:description", `Watch ${video.title} on Chuglii.`, true);
    const ogThumb = video.clean_thumbnail_url || video.thumbnail_url || "";
    setMeta("og:image", ogThumb, true);
    if (streamUrl || video.full_video_url) {
      setMeta("og:video", (streamUrl || video.full_video_url)!, true);
      setMeta("og:video:type", "video/mp4", true);
    }

    return () => {
      document.title = prevTitle;
    };
  }, [video, streamUrl]);

  const toggleSave = () => {
    if (!id) return;
    try {
      const raw = localStorage.getItem("chuglii_saved_myanmar");
      let list: string[] = raw ? JSON.parse(raw) : [];
      if (list.includes(id)) {
        list = list.filter((x) => x !== id);
        setIsSaved(false);
      } else {
        list.unshift(id);
        setIsSaved(true);
      }
      localStorage.setItem("chuglii_saved_myanmar", JSON.stringify(list));
    } catch {}
  };

  const handleShare = async () => {
    if (await copyText(window.location.href)) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    }
  };

  const handleCopyStream = async () => {
    const stream = streamUrl || video?.full_video_url || video?.detail_url;
    if (stream && await copyText(stream)) {
      setCopiedStream(true);
      window.setTimeout(() => setCopiedStream(false), 2000);
    }
  };

  if (isLoading) {
    return (
      <Layout>
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8 animate-pulse">
          <div className="h-6 w-32 bg-muted/60 rounded mb-6" />
          <div className="aspect-video w-full bg-muted/40 rounded-2xl mb-6" />
          <div className="h-8 w-3/4 bg-muted/60 rounded mb-4" />
          <div className="h-4 w-1/2 bg-muted/40 rounded" />
        </div>
      </Layout>
    );
  }

  if (error || !video) {
    return (
      <Layout>
        <div className="max-w-xl mx-auto px-4 py-20 text-center">
          <WarningCircle size={48} className="mx-auto text-rose-500 mb-4" />
          <h2 className="text-xl font-bold text-foreground mb-2">Video Not Found</h2>
          <p className="text-sm text-muted-foreground mb-6">
            This Myanmar video may have been removed or the ID is invalid.
          </p>
          <Link href={feedBasePath}>
            <span className="px-4 py-2 rounded-xl text-sm font-medium bg-rose-500 text-white cursor-pointer hover:bg-rose-600 transition-colors inline-flex items-center gap-2">
              <ArrowLeft size={16} /> Return to Myanmar Feed
            </span>
          </Link>
        </div>
      </Layout>
    );
  }

  const primaryDownloadUrl = !isSamusar
    ? (streamUrl || (video.full_video_url && !isUrlExpired(video.full_video_url) ? video.full_video_url : null))
    : null;
  const samusarEmbedUrl = isSamusar && video.source_post_id
    ? `https://www.samusar.com/embed/${video.source_post_id}`
    : null;

  return (
    <Layout>
      <div className="min-h-screen bg-background text-foreground pb-20">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pt-6">
          {/* Breadcrumb Header */}
          <div className="flex items-center justify-between gap-4 mb-4">
            <a href={backHref} onClick={handleBack}>
              <span className="inline-flex items-center gap-1.5 text-xs sm:text-sm font-medium text-muted-foreground hover:text-rose-400 transition-colors cursor-pointer">
                <ArrowLeft size={15} /> Back to Myanmar Feed
              </span>
            </a>

            <div className="flex items-center gap-2">
              <button
                onClick={toggleSave}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold border transition-all ${
                  isSaved
                    ? "bg-rose-500/20 text-rose-400 border-rose-500/40"
                    : "bg-secondary/70 hover:bg-secondary text-muted-foreground hover:text-foreground border-border/40"
                }`}
              >
                {isSaved ? <Check size={14} weight="bold" /> : <BookmarkSimple size={14} />}
                <span>{isSaved ? "Saved" : "Save Video"}</span>
              </button>

              <button
                onClick={handleShare}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold bg-secondary/70 hover:bg-secondary text-muted-foreground hover:text-foreground border border-border/40 transition-colors"
              >
                {copied ? <Check size={14} className="text-emerald-400" /> : <ShareNetwork size={14} />}
                <span>{copied ? "Copied" : "Share"}</span>
              </button>
            </div>
          </div>

          {/* Video Player Cinema Frame - Fully responsive, perfectly sized on mobile and desktop */}
          <div className="relative aspect-video w-full max-h-[72vh] mx-auto bg-black rounded-2xl overflow-hidden shadow-2xl border border-border/40">
            {isResolving ? (
              <div className="w-full h-full flex flex-col items-center justify-center p-6 text-center text-muted-foreground bg-black">
                <div className="w-10 h-10 border-3 border-rose-500/30 border-t-rose-500 rounded-full animate-spin mb-3" />
                <p className="text-sm font-medium text-foreground">Loading Video Stream...</p>
                <p className="text-xs text-muted-foreground mt-1">Connecting to Cloudflare high-speed stream server</p>
              </div>
            ) : !isSamusar && !useIframePlayer && streamUrl ? (
              <VideoPlayer
                key={`video-${streamUrl}-${retryNonce}`}
                src={streamUrl}
                poster={video.clean_thumbnail_url || video.thumbnail_url || undefined}
                title={video.title}
                autoPlay
                videoRef={videoRef}
                onError={handleVideoError}
                onReload={() => {
                  setUseIframePlayer(false);
                  setRetryNonce((n) => n + 1);
                  resolveFreshStream(true);
                }}
              />
            ) : samusarEmbedUrl ? (
              <PlayerFrame
                src={samusarEmbedUrl}
                resetKey={`${video.id}-${playerKey}`}
                title={video.title}
                poster={video.clean_thumbnail_url || video.thumbnail_url || undefined}
                referrerPolicy="origin"
                sandbox="allow-scripts allow-same-origin allow-presentation"
                onRetry={() => {
                  setPlayerKey((key) => key + 1);
                  resolveFreshStream(true);
                }}
              />
            ) : video.detail_url ? (
              <PlayerFrame
                src={buildEdgePlayerUrl(video.detail_url, {
                  title: video.title,
                  poster: video.clean_thumbnail_url || video.thumbnail_url || "",
                  detail: video.detail_url,
                })}
                resetKey={`${video.id}-${playerKey}`}
                title={video.title}
                poster={video.clean_thumbnail_url || video.thumbnail_url || undefined}
                onRetry={() => {
                  setPlayerKey((key) => key + 1);
                  resolveFreshStream(true);
                }}
              />
            ) : (
              <div className="w-full h-full flex flex-col items-center justify-center p-6 text-center text-muted-foreground bg-black">
                <FilmStrip size={48} className="mb-2 text-muted-foreground/60" />
                <p className="text-sm font-medium text-foreground">Video stream is temporarily unavailable.</p>
                <button
                  onClick={() => {
                    setUseIframePlayer(false);
                    setRetryNonce((n) => n + 1);
                    resolveFreshStream(true);
                  }}
                  className="mt-4 px-4 py-2 rounded-xl text-xs font-semibold bg-rose-500 text-white hover:bg-rose-600 transition-colors inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <ArrowClockwise size={14} /> Retry Stream
                </button>
              </div>
            )}
          </div>

          {/* Video Player Action Toolbar */}
          <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              {/* Reload / Refresh stream */}
              <button
                type="button"
                onClick={() => {
                  setPlayerKey((k) => k + 1);
                  resolveFreshStream(true);
                }}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold bg-rose-500/20 text-rose-300 hover:bg-rose-500/30 border border-rose-500/40 transition-colors cursor-pointer"
                title="Reload Video Stream"
              >
                <ArrowClockwise size={14} className="text-rose-400" />
                <span>Reload Stream</span>
              </button>

              {/* Player Mode Switcher: Native HTML5 vs Cinema Embed */}
              {!isSamusar && video.detail_url && streamUrl && (
                <button
                  type="button"
                  onClick={() => setUseIframePlayer((prev) => !prev)}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-medium bg-secondary/80 hover:bg-secondary text-foreground border border-border/40 transition-colors cursor-pointer"
                  title="Switch Player Engine"
                >
                  <MonitorPlay size={14} className="text-muted-foreground" />
                  <span>{useIframePlayer ? "Use Native Player" : "Use Cinema Embed"}</span>
                </button>
              )}

              {/* Copy Stream Link */}
              <button
                type="button"
                onClick={handleCopyStream}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-medium bg-secondary/80 hover:bg-secondary text-foreground border border-border/40 transition-colors cursor-pointer"
              >
                {copiedStream ? <Check size={14} className="text-emerald-400" /> : <LinkSimple size={14} />}
                <span>{copiedStream ? "Link Copied" : "Copy Link"}</span>
              </button>

              {/* Direct Download Button */}
              {primaryDownloadUrl && (
                <a
                  href={primaryDownloadUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  download={`${video.slug || "myanmar-video"}.mp4`}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-medium bg-secondary/80 hover:bg-secondary text-foreground border border-border/40 transition-colors"
                >
                  <DownloadSimple size={14} />
                  <span>Download MP4</span>
                </a>
              )}

              {/* Source Page */}
              {video.detail_url && (
                <a
                  href={video.detail_url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-medium text-muted-foreground hover:text-rose-400 transition-colors"
                >
                  <span>Source &rarr;</span>
                </a>
              )}
            </div>

            {/* Video Stats */}
            <div className="flex items-center gap-4 text-xs text-muted-foreground">
              <span className="flex items-center gap-1">
                <Eye size={14} />
                <span className="tabular-nums">
                  {video.views_raw && video.views_raw !== "0"
                    ? video.views_raw
                    : video.views_count > 0
                      ? `${video.views_count} views`
                      : "HD"}
                </span>
              </span>
              {video.raw_payload?.relative_time && (
                <span className="flex items-center gap-1">
                  <Clock size={14} />
                  <span>{video.raw_payload.relative_time}</span>
                </span>
              )}
            </div>
          </div>

          {/* Title and Metadata */}
          <div className="mt-6 p-6 rounded-2xl bg-card/40 border border-border/40">
            <h1 className="text-lg sm:text-2xl font-bold text-foreground leading-snug">
              {video.title}
            </h1>

            {/* Tags Badges */}
            {video.tags && video.tags.length > 0 && (
              <div className="mt-4 flex flex-wrap items-center gap-2">
                <span className="text-xs text-muted-foreground flex items-center gap-1">
                  <TagIcon size={13} /> Tags:
                </span>
                {video.tags
                  .filter((t) => !["🍑", "⭐️", "👇🏻"].includes(t))
                  .map((tag) => (
                    <Link key={tag} href={`${feedBasePath}?tag=${encodeURIComponent(tag)}`}>
                      <span className="px-2.5 py-1 rounded-lg text-xs font-medium bg-secondary/80 hover:bg-rose-500/20 hover:text-rose-400 text-muted-foreground border border-border/30 transition-colors cursor-pointer">
                        #{tag}
                      </span>
                    </Link>
                  ))}
              </div>
            )}
          </div>

          {/* Related Videos */}
          <div className="mt-10">
            <h2 className="text-base sm:text-lg font-bold text-foreground mb-4 flex items-center gap-2">
              <Sparkle size={18} className="text-rose-400" />
              <span>More Myanmar Videos</span>
            </h2>

            {relatedLoading ? (
              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4">
                {Array.from({ length: 4 }).map((_, i) => (
                  <div key={i} className="rounded-2xl bg-card/40 border border-border/40 overflow-hidden animate-pulse">
                    <div className="aspect-[16/10] bg-muted/60" />
                    <div className="p-3 space-y-2">
                      <div className="h-4 bg-muted/60 rounded w-3/4" />
                      <div className="h-3 bg-muted/40 rounded w-1/2" />
                    </div>
                  </div>
                ))}
              </div>
            ) : relatedVideos && relatedVideos.length > 0 ? (
              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4">
                {relatedVideos.map((rv) => (
                  <MyanmarCard key={rv.id} video={rv} site={activeSite} />
                ))}
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">No related Myanmar videos found.</p>
            )}
          </div>
        </div>
      </div>
    </Layout>
  );
}

// asset-cache-bust: 2026-11-25T2 (poisoned /assets/* immutable entries)

if (typeof window !== "undefined") { (window as unknown as { __chunkBuilds?: Record<string, number> }).__chunkBuilds = { b2: 1 }; }
