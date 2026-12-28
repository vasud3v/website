import { useRef, useState, useEffect, useMemo, useCallback } from "react";
import { useParams, Link, useLocation } from "wouter";
import { getSavedFeedUrl, handleSmartBack } from "@/lib/pagination-progress";
import { Layout } from "@/components/Layout";
import { VideoPlayer } from "@/components/VideoPlayer";
import { PlayerFrame } from "@/components/PlayerFrame";
import { LeakCard } from "@/components/LeakCard";
import { copyText } from "@/lib/clipboard";
import { buildEdgePlayerUrl, isDirectVideoUrl } from "@/lib/video-source";
import {
  useScrapedVideoById,
  useScrapedRelatedVideos,
  isViralMmsSite,
  type ViralMmsSite,
  type ScrapedVideo,
} from "@/hooks/useScrapedVideos";
import {
  Flame,
  ArrowLeft,
  Clock,
  Eye,
  ThumbsUp,
  Tag as TagIcon,
  ShareNetwork,
  DownloadSimple,
  Play,
  Check,
  FilmStrip,
  WarningCircle,
  Sparkle,
  BookmarkSimple,
  LinkSimple,
  User
} from "@phosphor-icons/react";

function needsViralStreamProxy(url: string): boolean {
  const u = url.toLowerCase();
  return u.includes("spicymms.com") || u.includes("indianbfclips.com");
}

function isDirectIframeEmbed(url: string): boolean {
  const u = url.toLowerCase();
  return (
    u.includes("lplaygo") ||
    u.includes("luluvido") ||
    u.includes("lulustream") ||
    u.includes("luluvdo") ||
    u.includes("voe.sx") ||
    u.includes("streamtape") ||
    u.includes("filemoon") ||
    u.includes("dood") ||
    u.includes("bysezejataos") ||
    u.includes("streamwish") ||
    u.includes("mixdrop")
  );
}

export default function LeakWatch() {
  const { site: routeSite, id } = useParams<{ site?: string; id: string }>();
  const activeSite: ViralMmsSite = isViralMmsSite(routeSite) ? routeSite : "mmsvibex";
  const feedBasePath = activeSite === "mmsvibex" ? "/leak" : `/leak/${activeSite}`;
  const feedKey = `leak_${activeSite}`;
  const [, setLocation] = useLocation();
  const backHref = useMemo(() => getSavedFeedUrl(feedKey, feedBasePath), [feedKey, feedBasePath]);
  const handleBack = useCallback((e?: React.MouseEvent) => {
    if (e && (e.metaKey || e.ctrlKey || e.shiftKey)) return;
    if (e) e.preventDefault();
    handleSmartBack(feedBasePath, feedKey, setLocation);
  }, [feedBasePath, feedKey, setLocation]);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  const [copied, setCopied] = useState(false);
  const [copiedStream, setCopiedStream] = useState(false);
  const [isSaved, setIsSaved] = useState(false);
  const [selectedServerUrl, setSelectedServerUrl] = useState<string | null>(null);
  const [playerKey, setPlayerKey] = useState(0);

  // A stale mirror from the previous video must never stick across navigation.
  useEffect(() => {
    setSelectedServerUrl(null);
    setPlayerKey(0);
  }, [id]);

  const { data: video, isLoading, error } = useScrapedVideoById(id, activeSite);
  const { data: relatedVideos, isLoading: relatedLoading } = useScrapedRelatedVideos(id, video, 12, activeSite);

  const poster = video?.clean_thumbnail_url || video?.thumbnail_url || "";
  const primaryVideoUrl = video?.full_video_url || "";
  // Preserve the historical rule for the primary source: only a bare file URL
  // opens natively by default. Signed/query URLs stay on the embed path unless
  // the user explicitly selects a direct mirror.
  const primaryIsPlainDirect = Boolean(
    primaryVideoUrl && !/[?#]/.test(primaryVideoUrl) && isDirectVideoUrl(primaryVideoUrl),
  );

  const rawPayload = video?.raw_payload as any;
  const servers: Array<{ name: string; embed_url: string }> = rawPayload?.servers || [];
  const defaultEmbedUrl = rawPayload?.embed_url || (!primaryIsPlainDirect ? (primaryVideoUrl || video?.trailer_preview_url) : null);
  const activeEmbedUrl = selectedServerUrl || defaultEmbedUrl;
  const rawDirectSrc = activeEmbedUrl && isDirectVideoUrl(activeEmbedUrl)
    ? activeEmbedUrl
    : primaryIsPlainDirect ? primaryVideoUrl : null;
  const activeDirectSrc = rawDirectSrc && needsViralStreamProxy(rawDirectSrc)
    ? `/api/player/stream?url=${encodeURIComponent(rawDirectSrc)}`
    : rawDirectSrc;

  const resolvedEmbedUrl = activeEmbedUrl && !isDirectVideoUrl(activeEmbedUrl)
    ? (isDirectIframeEmbed(activeEmbedUrl)
        ? activeEmbedUrl
        : buildEdgePlayerUrl(activeEmbedUrl, {
            title: video?.title,
            poster,
            detail: video?.detail_url || activeEmbedUrl,
          }))
    : null;

  const mirrorUrls = servers.map((server) => server.embed_url).filter(Boolean);
  const selectNextMirror = () => {
    if (mirrorUrls.length < 2) {
      setPlayerKey((key) => key + 1);
      return;
    }
    const currentIndex = mirrorUrls.indexOf(activeEmbedUrl || "");
    setSelectedServerUrl(mirrorUrls[(currentIndex + 1) % mirrorUrls.length]);
    setPlayerKey((key) => key + 1);
  };

  // Check saved state from localStorage
  useEffect(() => {
    if (!id) return;
    try {
      const raw = localStorage.getItem("chuglii_saved_leaks");
      const list: string[] = raw ? JSON.parse(raw) : [];
      setIsSaved(list.includes(id));
    } catch {
      setIsSaved(false);
    }
  }, [id]);

  // Dynamic SEO & OpenGraph Document Meta Tags
  useEffect(() => {
    if (!video) return;
    const prevTitle = document.title;
    document.title = `${video.title} - Chuglii Leaks`;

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

    setMeta("description", `Watch ${video.title} on Chuglii. High quality viral MMS leaks & private video archives.`);
    setMeta("og:title", `${video.title} | Viral MMS Leak`, true);
    setMeta("og:description", `Watch ${video.title} - Duration ${video.duration_formatted || "HD"} on Chuglii.`, true);
    setMeta("og:image", video.clean_thumbnail_url || video.thumbnail_url || "", true);
    if (video.full_video_url) {
      setMeta("og:video", video.full_video_url, true);
      setMeta("og:video:type", "video/mp4", true);
    }
    setMeta("twitter:title", video.title);
    setMeta("twitter:image", video.clean_thumbnail_url || video.thumbnail_url || "");

    return () => {
      document.title = prevTitle;
    };
  }, [video]);

  const toggleSave = () => {
    if (!id) return;
    try {
      const raw = localStorage.getItem("chuglii_saved_leaks");
      let list: string[] = raw ? JSON.parse(raw) : [];
      if (list.includes(id)) {
        list = list.filter((x) => x !== id);
        setIsSaved(false);
      } else {
        list.unshift(id);
        setIsSaved(true);
      }
      localStorage.setItem("chuglii_saved_leaks", JSON.stringify(list));
    } catch {}
  };

  const handleShare = async () => {
    if (await copyText(window.location.href)) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    }
  };

  const handleCopyStream = async () => {
    const stream = video?.full_video_url || video?.trailer_preview_url;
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
            This leak video may have been removed or the ID is invalid.
          </p>
          <Link href={feedBasePath}>
            <span className="px-4 py-2 rounded-xl text-sm font-medium bg-rose-500 text-white cursor-pointer hover:bg-rose-600 transition-colors inline-flex items-center gap-2">
              <ArrowLeft size={16} /> Return to Leaks Catalog
            </span>
          </Link>
        </div>
      </Layout>
    );
  }

  const primaryStream = video.full_video_url || video.trailer_preview_url;

  return (
    <Layout>
      <div className="min-h-screen bg-background text-foreground pb-20">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pt-6">
          {/* Breadcrumb Header */}
          <div className="flex items-center justify-between gap-4 mb-4">
            <a href={backHref} onClick={handleBack}>
              <span className="inline-flex items-center gap-1.5 text-xs sm:text-sm font-medium text-muted-foreground hover:text-rose-400 transition-colors cursor-pointer">
                <ArrowLeft size={15} /> Back to Leaks Feed
              </span>
            </a>

            <div className="flex items-center gap-2">
              {/* Save / Favorite Button */}
              <button
                onClick={toggleSave}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold border transition-all ${
                  isSaved
                    ? "bg-rose-500 text-white border-rose-500 shadow-md shadow-rose-500/20"
                    : "bg-secondary/70 hover:bg-secondary text-muted-foreground hover:text-foreground border-border/40"
                }`}
                title={isSaved ? "Saved to Favorites" : "Save to Favorites"}
              >
                <BookmarkSimple size={15} weight={isSaved ? "fill" : "bold"} />
                <span>{isSaved ? "Saved" : "Save"}</span>
              </button>

              {/* Share Button */}
              <button
                onClick={handleShare}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold bg-secondary/70 hover:bg-secondary text-muted-foreground hover:text-foreground border border-border/40 transition-colors"
              >
                {copied ? (
                  <>
                    <Check size={14} className="text-emerald-400" />
                    <span className="text-emerald-400">Copied!</span>
                  </>
                ) : (
                  <>
                    <ShareNetwork size={14} />
                    <span>Share</span>
                  </>
                )}
              </button>
            </div>
          </div>

          {/* Video Player Cinema Frame */}
          <div className="relative aspect-video w-full max-h-[70vh] mx-auto bg-black rounded-2xl overflow-hidden shadow-2xl border border-border/30">
            {activeDirectSrc ? (
              <VideoPlayer
                key={`leak-${id}-${playerKey}-${activeDirectSrc}`}
                src={activeDirectSrc}
                poster={poster || undefined}
                title={video.title}
                autoPlay
                videoRef={videoRef}
              />
            ) : resolvedEmbedUrl ? (
              <PlayerFrame
                src={resolvedEmbedUrl}
                resetKey={`${id}-${playerKey}`}
                title={video.title}
                poster={poster || undefined}
                onRetry={() => setPlayerKey((key) => key + 1)}
                onNextSource={mirrorUrls.length > 1 ? selectNextMirror : undefined}
              />
            ) : (
              <div className="w-full h-full flex flex-col items-center justify-center p-6 text-center text-muted-foreground">
                <FilmStrip size={48} className="mb-2 text-muted-foreground/60" />
                <p className="text-sm">Stream link is temporarily unavailable.</p>
                {video.detail_url && (
                  <a
                    href={video.detail_url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-xs text-rose-400 hover:underline mt-2"
                  >
                    View Original Source &rarr;
                  </a>
                )}
              </div>
            )}
          </div>

          {/* Multi-Server Mirror Selector (if available) */}
          {servers && servers.length > 1 && (
            <div className="mt-3 flex flex-wrap items-center gap-2 p-3 rounded-xl bg-card/60 border border-border/40 text-xs">
              <span className="text-muted-foreground font-medium flex items-center gap-1">
                <Sparkle size={14} className="text-rose-400" /> Server Mirrors:
              </span>
              {servers.map((srv, idx) => {
                const isSelected = activeEmbedUrl === srv.embed_url;
                return (
                  <button
                    key={srv.name + idx}
                    onClick={() => {
                      setSelectedServerUrl(srv.embed_url);
                      setPlayerKey((key) => key + 1);
                    }}
                    className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer ${
                      isSelected
                        ? "bg-rose-500 text-white shadow-sm"
                        : "bg-secondary/70 hover:bg-secondary text-muted-foreground hover:text-foreground border border-border/30"
                    }`}
                  >
                    {srv.name}
                  </button>
                );
              })}
            </div>
          )}

          {/* Video Action Toolbar */}
          <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              {/* Direct Download / External Stream Button */}
              {primaryStream && (
                <a
                  href={activeDirectSrc || primaryStream}
                  target="_blank"
                  rel="noopener noreferrer"
                  download={activeDirectSrc ? "" : undefined}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs sm:text-sm font-semibold bg-rose-500 hover:bg-rose-600 text-white shadow-sm transition-all"
                >
                  <DownloadSimple size={16} weight="bold" />
                  <span>{activeDirectSrc ? "Download MP4" : "Open Stream Mirror"}</span>
                </a>
              )}

              {/* Copy Direct Stream Link */}
              {primaryStream && (
                <button
                  onClick={handleCopyStream}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs sm:text-sm font-medium bg-secondary/80 hover:bg-secondary text-foreground border border-border/40 transition-colors"
                >
                  {copiedStream ? (
                    <>
                      <Check size={16} className="text-emerald-400" />
                      <span className="text-emerald-400 font-semibold">Stream Copied!</span>
                    </>
                  ) : (
                    <>
                      <LinkSimple size={16} />
                      <span>Copy Stream Link</span>
                    </>
                  )}
                </button>
              )}
            </div>

            {/* Original Source Reference */}
            {video.detail_url && (
              <a
                href={video.detail_url}
                target="_blank"
                rel="noopener noreferrer"
                className="text-xs text-muted-foreground hover:text-rose-400 transition-colors flex items-center gap-1"
              >
                <span>Source: {video.source_site}</span> &rarr;
              </a>
            )}
          </div>

          {/* Video Metadata & Title */}
          <div className="mt-4 p-5 bg-card/40 border border-border/40 rounded-2xl backdrop-blur-sm">
            <div className="flex flex-col md:flex-row md:items-start justify-between gap-4">
              <div className="flex-1">
                <h1 className="text-lg sm:text-2xl font-bold tracking-tight text-foreground leading-snug">
                  {video.title}
                </h1>

                <div className="flex flex-wrap items-center gap-4 mt-3 text-xs sm:text-sm text-muted-foreground">
                  {video.duration_formatted && video.duration_formatted !== "00:00" && (
                    <span className="flex items-center gap-1 text-foreground font-medium">
                      <Clock size={15} className="text-rose-500" /> {video.duration_formatted}
                    </span>
                  )}
                  {video.views_raw && (
                    <span className="flex items-center gap-1">
                      <Eye size={15} /> {video.views_raw} views
                    </span>
                  )}
                  {video.rating_score !== null && (
                    <span className="flex items-center gap-1 text-emerald-400 font-semibold">
                      <ThumbsUp size={15} weight="fill" /> {video.rating_raw}
                    </span>
                  )}
                  {video.published_at && (
                    <span>
                      Added {Number.isNaN(new Date(video.published_at).getTime()) ? video.published_at : new Date(video.published_at).toLocaleDateString()}
                    </span>
                  )}
                  <span className="px-2 py-0.5 rounded-full bg-rose-500/10 text-rose-400 border border-rose-500/20 text-[11px] font-semibold uppercase">
                    {video.source_site}
                  </span>
                </div>
              </div>
            </div>

            {/* Performer / Model section */}
            {video.actors && video.actors.length > 0 && (
              <div className="mt-3 flex flex-wrap items-center gap-1.5">
                <span className="text-xs text-muted-foreground mr-1 flex items-center gap-1">
                  <User size={13} className="text-rose-400" /> Model / Performer:
                </span>
                {video.actors.map((actor) => (
                  <Link key={actor} href={`${feedBasePath}?q=${encodeURIComponent(actor)}`}>
                    <span className="px-2.5 py-1 rounded-lg bg-rose-500/10 hover:bg-rose-500/20 text-xs text-rose-400 font-semibold border border-rose-500/20 transition-colors cursor-pointer">
                      {actor.replace(/-/g, " ")}
                    </span>
                  </Link>
                ))}
              </div>
            )}

            {/* Tags section */}
            {video.tags && video.tags.length > 0 && (
              <div className="mt-4 pt-4 border-t border-border/30 flex flex-wrap items-center gap-1.5">
                <span className="text-xs text-muted-foreground mr-1 flex items-center gap-1">
                  <TagIcon size={13} /> Tags:
                </span>
                {video.tags.map((t) => (
                  <Link key={t} href={`${feedBasePath}?tag=${encodeURIComponent(t)}`}>
                    <span className="px-2.5 py-1 rounded-lg bg-secondary/80 hover:bg-secondary text-xs text-muted-foreground hover:text-foreground font-medium border border-border/30 transition-colors cursor-pointer">
                      #{t}
                    </span>
                  </Link>
                ))}
              </div>
            )}
          </div>

          {/* Related Videos Grid */}
          <div className="mt-12">
            <div className="flex items-center justify-between mb-4 gap-3">
              <div className="flex items-center gap-2">
                <Flame size={20} weight="fill" className="text-rose-500" />
                <div>
                  <h2 className="text-lg sm:text-xl font-bold tracking-tight text-foreground">
                    More leaks like this
                  </h2>
                  <p className="text-[11px] text-muted-foreground">
                    Matched by tags, model and newly added clips
                  </p>
                </div>
              </div>
              <Link
                href={feedBasePath}
                className="shrink-0 text-xs font-semibold text-rose-400 hover:text-rose-300 hover:underline"
              >
                View all
              </Link>
            </div>

            {relatedLoading ? (
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4 sm:gap-5">
                {Array.from({ length: 8 }).map((_, i) => (
                  <div key={i} className="space-y-2">
                    <div className="aspect-video bg-muted/40 rounded-lg animate-pulse" />
                    <div className="h-3 w-3/4 bg-muted/40 rounded animate-pulse" />
                  </div>
                ))}
              </div>
            ) : relatedVideos && relatedVideos.length > 0 ? (
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4 sm:gap-5">
                {relatedVideos.map((item) => (
                  <LeakCard key={item.id} video={item} site={activeSite} />
                ))}
              </div>
            ) : (
              <div className="text-center py-10 rounded-xl border border-border/40 bg-card/40 text-muted-foreground text-sm">
                No close matches yet.{" "}
                <Link href={feedBasePath} className="text-rose-400 hover:underline font-semibold">
                  Browse the full leak feed
                </Link>
                .
              </div>
            )}
          </div>
        </div>
      </div>
    </Layout>
  );
}

// asset-cache-bust: 2026-11-25T2 (poisoned /assets/* immutable entries)

if (typeof window !== "undefined") { (window as unknown as { __chunkBuilds?: Record<string, number> }).__chunkBuilds = { b2: 1 }; }
