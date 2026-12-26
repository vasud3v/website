import { useState, useEffect, useMemo } from "react";
import { useRoute, Link, useLocation } from "wouter";
import { Layout } from "@/components/Layout";
import {
  useTanhua911VideoById,
  useTanhua911Videos,
  tanhua911DisplayTitle,
} from "@/hooks/useTanhua911Videos";
import { Tanhua911Card } from "@/components/Tanhua911Card";
import { HlsVideoPlayer } from "@/components/HlsVideoPlayer";
import { resolveApiPath } from "@/lib/api-base";
import { proxyImageUrl, proxyUrl } from "@/lib/proxy-url";
import { usePageSeo } from "@/lib/seo";
import { copyText } from "@/lib/clipboard";
import { rankRelatedVideos } from "@/lib/recommendations";
import {
  ArrowLeft,
  Clock,
  BookmarkSimple,
  Check,
  ShareNetwork,
  Sparkle,
  FilmStrip,
  LinkSimple,
  ArrowClockwise,
  MonitorPlay,
} from "@phosphor-icons/react";
import { getSavedFeedUrl, handleSmartBack } from "@/lib/pagination-progress";

const SAVED_STORAGE_KEY = "tanhua911_saved_videos";
const FEED_KEY = "chinese_tanhua911";

export default function Tanhua911Watch() {
  const [, params] = useRoute("/chinese/tanhua911/video/:id");
  const [, setLocation] = useLocation();
  const id = params?.id;

  const { data: video, isLoading, error } = useTanhua911VideoById(id);
  const { data: relatedPool } = useTanhua911Videos({
    category: video?.categories?.[0] || undefined,
    limit: 48,
    sort: "newest",
    includeCount: false,
  });

  const [isSaved, setIsSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const [streamError, setStreamError] = useState(false);

  useEffect(() => {
    setStreamError(false);
    setRetryNonce(0);
  }, [id]);

  useEffect(() => {
    if (!id) return;
    try {
      const stored = localStorage.getItem(SAVED_STORAGE_KEY);
      if (stored) {
        const list = JSON.parse(stored) as string[];
        setIsSaved(list.includes(id));
      }
    } catch {
      // ignore storage errors
    }
  }, [id]);

  const toggleSave = () => {
    if (!id) return;
    try {
      const stored = localStorage.getItem(SAVED_STORAGE_KEY);
      const list: string[] = stored ? JSON.parse(stored) : [];
      const next = list.includes(id)
        ? list.filter((x) => x !== id)
        : [...list, id];
      localStorage.setItem(SAVED_STORAGE_KEY, JSON.stringify(next));
      setIsSaved(!isSaved);
    } catch {
      // ignore storage errors
    }
  };

  const backHref = useMemo(
    () => getSavedFeedUrl(FEED_KEY, "/chinese/tanhua911"),
    [],
  );

  const handleBack = (e: React.MouseEvent) => {
    e.preventDefault();
    handleSmartBack("/chinese/tanhua911", FEED_KEY, setLocation);
  };

  const displayTitle = video ? tanhua911DisplayTitle(video) : "";
  const rawThumb = video?.clean_thumbnail_url || video?.thumbnail_url || "";
  const proxiedPoster = rawThumb.startsWith("http")
    ? proxyImageUrl(rawThumb) || rawThumb
    : undefined;

  usePageSeo(
    video
      ? {
          title: `${displayTitle} - 911 Tanhua`,
          description: `Watch ${displayTitle} in the isolated 911 Tanhua Chinese archive.`,
          path: `/chinese/tanhua911/video/${video.id}`,
          image: proxiedPoster || null,
          type: "video.other",
        }
      : null,
  );

  const hlsCandidates = useMemo(() => {
    if (!video) return [];
    const list: string[] = [];
    // Primary: live playback token resolver (mints fresh ~2h AliCDN auth_key per play)
    if (/^[1-9][0-9]{0,18}$/.test(video.source_post_id || "")) {
      list.push(
        resolveApiPath(
          `/api/911tanhua/resolve?id=${encodeURIComponent(video.source_post_id)}&v=${retryNonce}`,
        ),
      );
    }
    // Secondary: any non-sentinel direct HLS URL stored on the row
    const rawStream = (video.full_video_url || "").trim();
    if (rawStream && rawStream !== "resolve" && rawStream.startsWith("http")) {
      list.push(proxyUrl(rawStream) || rawStream);
    }
    return list;
  }, [video, retryNonce]);

  const related = useMemo(
    () => rankRelatedVideos(video, relatedPool?.items || [], 8),
    [relatedPool, video],
  );

  const handleShare = async () => {
    const ok = await copyText(window.location.href);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }
  };

  const handleCopyDetail = async () => {
    if (!video?.detail_url) return;
    const ok = await copyText(video.detail_url);
    if (ok) {
      setCopiedLink(true);
      setTimeout(() => setCopiedLink(false), 1800);
    }
  };

  if (isLoading) {
    return (
      <Layout>
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pt-8 pb-20 space-y-6 animate-pulse">
          <div className="h-5 w-44 bg-muted/50 rounded" />
          <div className="aspect-video w-full bg-muted/40 rounded-2xl" />
          <div className="h-28 w-full bg-muted/30 rounded-2xl" />
        </div>
      </Layout>
    );
  }

  if (error || !video) {
    return (
      <Layout>
        <div className="max-w-3xl mx-auto px-4 py-24 text-center space-y-4">
          <FilmStrip size={48} className="mx-auto text-muted-foreground/40" />
          <h1 className="text-xl font-bold text-foreground">Video Not Found</h1>
          <p className="text-sm text-muted-foreground">
            This 911 Tanhua video may have been removed or the ID is invalid.
          </p>
          <Link href="/chinese/tanhua911">
            <span className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-amber-500 text-white text-xs font-semibold cursor-pointer">
              <ArrowLeft size={16} /> Return to 911 Tanhua Feed
            </span>
          </Link>
        </div>
      </Layout>
    );
  }

  return (
    <Layout>
      <div className="min-h-screen bg-background text-foreground pb-20">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pt-6">
          <div className="flex items-center justify-between gap-4 mb-4">
            <a href={backHref} onClick={handleBack}>
              <span className="inline-flex items-center gap-1.5 text-xs sm:text-sm font-medium text-muted-foreground hover:text-amber-400 transition-colors cursor-pointer">
                <ArrowLeft size={15} /> Back to 911 Tanhua Feed
              </span>
            </a>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={toggleSave}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold border transition-all ${
                  isSaved
                    ? "bg-amber-500/20 text-amber-400 border-amber-500/40"
                    : "bg-secondary/70 hover:bg-secondary text-muted-foreground hover:text-foreground border-border/40"
                }`}
              >
                {isSaved ? <Check size={14} weight="bold" /> : <BookmarkSimple size={14} />}
                <span>{isSaved ? "Saved" : "Save"}</span>
              </button>
              <button
                type="button"
                onClick={handleShare}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold bg-secondary/70 hover:bg-secondary text-muted-foreground hover:text-foreground border border-border/40 transition-colors"
              >
                {copied ? <Check size={14} className="text-emerald-400" /> : <ShareNetwork size={14} />}
                <span>{copied ? "Copied" : "Share"}</span>
              </button>
            </div>
          </div>

          <div className="relative aspect-video w-full max-h-[72vh] mx-auto bg-black rounded-2xl overflow-hidden shadow-2xl border border-border/40">
            {streamError || hlsCandidates.length === 0 ? (
              <div className="w-full h-full flex flex-col items-center justify-center p-6 text-center text-muted-foreground bg-black">
                <FilmStrip size={48} className="mb-2 text-muted-foreground/60" />
                <p className="text-sm font-medium text-foreground">
                  {hlsCandidates.length === 0
                    ? "No playable source available."
                    : "Video stream is temporarily unavailable."}
                </p>
                <button
                  type="button"
                  onClick={() => {
                    setStreamError(false);
                    setRetryNonce((n) => n + 1);
                  }}
                  className="mt-4 px-4 py-2 rounded-xl text-xs font-semibold bg-amber-500 text-white hover:bg-amber-600 transition-colors inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <ArrowClockwise size={14} /> Retry Stream
                </button>
              </div>
            ) : (
              <HlsVideoPlayer
                key={`tanhua911-hls-${video.id}-${retryNonce}`}
                candidates={hlsCandidates}
                poster={proxiedPoster}
                title={displayTitle}
                autoPlay
                sourceQualityLabel={video.quality_label || undefined}
                onExhausted={() => setStreamError(true)}
              />
            )}
          </div>

          <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  setStreamError(false);
                  setRetryNonce((n) => n + 1);
                }}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold bg-amber-500/20 text-amber-300 hover:bg-amber-500/30 border border-amber-500/40 transition-colors cursor-pointer"
                title="Reload Video Stream"
              >
                <ArrowClockwise size={14} className="text-amber-400" />
                <span>Reload Stream</span>
              </button>

              {video.detail_url && (
                <button
                  type="button"
                  onClick={handleCopyDetail}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-medium bg-secondary/80 hover:bg-secondary text-foreground border border-border/40 transition-colors cursor-pointer"
                >
                  {copiedLink ? <Check size={14} className="text-emerald-400" /> : <LinkSimple size={14} />}
                  <span>{copiedLink ? "Link Copied" : "Copy Source"}</span>
                </button>
              )}

              {video.detail_url && (
                <a
                  href={video.detail_url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-medium text-muted-foreground hover:text-amber-400 transition-colors"
                >
                  <span>Source &rarr;</span>
                </a>
              )}
            </div>

            <div className="flex items-center gap-4 text-xs text-muted-foreground">
              {video.duration_formatted && (
                <span className="flex items-center gap-1">
                  <Clock size={14} />
                  <span>{video.duration_formatted}</span>
                </span>
              )}
              {(video.resolution || video.quality_label) && (
                <span className="flex items-center gap-1">
                  <MonitorPlay size={14} />
                  <span>{video.resolution || video.quality_label}</span>
                </span>
              )}
            </div>
          </div>

          <div className="mt-6 p-6 rounded-2xl bg-card/40 border border-border/40">
            <div className="flex flex-wrap items-center gap-2 mb-2">
              {video.region_en && (
                <span className="px-2 py-0.5 rounded-md text-[11px] font-semibold bg-amber-500/15 text-amber-400 border border-amber-500/30">
                  {video.region_en}
                </span>
              )}
              <span className="px-2 py-0.5 rounded-md text-[11px] font-semibold flex items-center gap-1 bg-amber-500/15 text-amber-400 border border-amber-500/30">
                <MonitorPlay size={11} />
                HLS Stream
              </span>
            </div>
            <h1 className="text-lg sm:text-2xl font-bold text-foreground leading-snug">
              {displayTitle}
            </h1>

            {video.tags && video.tags.length > 0 && (
              <div className="mt-4 flex flex-wrap items-center gap-2">
                <span className="text-xs text-muted-foreground">Tags:</span>
                {video.tags.map((tag) => (
                  <Link key={tag} href={`/chinese/tanhua911?q=${encodeURIComponent(tag)}`}>
                    <span className="px-2.5 py-1 rounded-lg text-xs font-medium bg-secondary/80 hover:bg-amber-500/20 hover:text-amber-400 text-muted-foreground border border-border/30 transition-colors cursor-pointer">
                      #{tag}
                    </span>
                  </Link>
                ))}
              </div>
            )}
          </div>

          {related.length > 0 && (
            <div className="mt-10">
              <h2 className="text-base sm:text-lg font-bold text-foreground mb-4 flex items-center gap-2">
                <Sparkle size={18} className="text-amber-400" />
                <span>More like this</span>
              </h2>
              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4">
                {related.map((rv) => (
                  <Tanhua911Card key={rv.id} video={rv} />
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </Layout>
  );
}
