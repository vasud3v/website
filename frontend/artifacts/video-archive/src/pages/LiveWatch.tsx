import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useParams, Link } from "wouter";
import { ArrowLeft, MonitorPlay, WifiHigh } from "@phosphor-icons/react";
import { Layout } from "@/components/Layout";
import { HlsVideoPlayer } from "@/components/HlsVideoPlayer";
import { SkeletonDetailPage } from "@/components/skeletons/PageSkeletons";

interface ResolvedStream {
  id: string;
  m3u8_url: string;
  poster_url: string | null;
  live: boolean;
  title_en?: string | null;
}

interface RemuxInfo {
  status: string;
  url?: string;
}

interface LiveStreamListItem {
  id: string;
  title: string;
  title_en?: string | null;
  thumbnail_url?: string | null;
  quality_label?: string | null;
  has_frame?: boolean;
}

async function fetchLiveStreamList(): Promise<{ streams: LiveStreamListItem[] }> {
  const res = await fetch("/api/live/streams");
  if (!res.ok) throw new Error(`Failed to load live streams (${res.status})`);
  return res.json();
}

function qualityRank(label?: string | null): number {
  const m = label?.match(/(\d+)p/i);
  return m ? Number(m[1]) : 0;
}

/** Shared with LiveFeed for hover/mount prefetch (same react-query key,
 *  so a prefetched resolve makes the watch page render instantly). */
export async function resolveStream(
  id: string,
  fresh = false,
): Promise<{ stream: ResolvedStream; remux?: RemuxInfo }> {
  const res = await fetch(
    `/api/live/resolve?id=${encodeURIComponent(id)}${fresh ? "&fresh=1" : ""}`,
  );
  if (!res.ok) throw new Error(`Failed to resolve stream (${res.status})`);
  return res.json();
}

/**
 * Watch page for a live monitoring stream. The API resolves the signed HLS
 * manifest at request time (tokens are minted per upstream page render); the
 * manifest itself is played through the same-origin /api/media proxy, which
 * rewrites segment and AES-key URIs back to us.
 */
export function LiveWatch() {
  const { id } = useParams();
  const [retryNonce, setRetryNonce] = useState(0);
  const [healedStream, setHealedStream] = useState<ResolvedStream | null>(null);
  const [healing, setHealing] = useState(false);
  // Server-side remux (silence-filled clean HLS). While it renders we play
  // the upstream feed; when it lands we hot-swap sources at the playhead.
  const [remuxUrl, setRemuxUrl] = useState<string | null>(null);
  const swapTimeRef = useRef<number | undefined>(undefined);
  // Cloudflare edge cache status of the proxied playlist (Edge vs Origin).
  const [netInfo, setNetInfo] = useState<{ where: string; ms: number | null } | null>(null);
  // Rotate live frame thumbnails while the tab is visible.
  const [thumbTick, setThumbTick] = useState(0);
  useEffect(() => {
    const t = window.setInterval(() => {
      if (document.visibilityState === "visible") setThumbTick((n) => n + 1);
    }, 120_000);
    return () => window.clearInterval(t);
  }, []);

  const { data, isLoading, isError, refetch, isFetching } = useQuery({
    queryKey: ["live-resolve", id],
    queryFn: () => resolveStream(id!),
    enabled: !!id,
    staleTime: 30_000,
    retry: 1,
    // While the remux renders, keep asking — the response flips to
    // status:"ready" with a local URL, and we switch over seamlessly.
    refetchInterval: (query) =>
      query.state.data?.remux?.status === "ready" ||
      query.state.data?.remux?.status === "disabled" ||
      remuxUrl
        ? false
        : 20_000,
  });

  // Hot-swap to the remuxed stream the moment it lands (remounts the player
  // with the clean local source, resuming at the current playhead).
  // NOTE: must live above the early returns — Rules of Hooks.
  const remux = data?.remux;
  useEffect(() => {
    if (remux?.status === "ready" && remux.url && remuxUrl === null) {
      swapTimeRef.current = document.querySelector("video")?.currentTime ?? undefined;
      setRemuxUrl(remux.url);
      setRetryNonce((n) => n + 1);
    }
  }, [remux?.status, remux?.url, remuxUrl]);

  // One same-origin probe of the proxied playlist → is the edge cache serving
  // it (fast) or is it still coming from the slow origin? Reads the worker's
  // Server-Timing + X-Live-Playlist headers. Best-effort and isolated.
  const probeM3u8 = data?.stream?.m3u8_url;
  useEffect(() => {
    if (!probeM3u8) return;
    let cancelled = false;
    const t0 = performance.now();
    fetch(`/api/media?url=${encodeURIComponent(probeM3u8)}`)
      .then((r) => {
        if (cancelled) return;
        const where = r.headers.get("x-live-playlist") || "origin";
        const dur = /dur=([\d.]+)/.exec(r.headers.get("server-timing") || "");
        setNetInfo({
          where: where === "edge-hit" ? "edge" : "origin",
          ms: dur ? Math.round(Number(dur[1])) : Math.round(performance.now() - t0),
        });
        r.body?.cancel?.();
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [probeM3u8]);

  // Reset per-video player state when navigating between recommended live streams.
  useEffect(() => {
    setHealedStream(null);
    setRemuxUrl(null);
    setRetryNonce(0);
    setNetInfo(null);
  }, [id]);

  // Reuse the same cached ["live-streams"] query as LiveFeed for recommendations.
  const { data: liveListData } = useQuery({
    queryKey: ["live-streams"],
    queryFn: fetchLiveStreamList,
    enabled: !!id,
    staleTime: 60_000,
  });

  const currentTitle = healedStream?.title_en || data?.stream?.title_en || "";
  const recommendedStreams = (() => {
    const others = (liveListData?.streams ?? []).filter((s) => s.id !== id);
    if (!others.length) return [];
    const tokens = new Set(
      currentTitle.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w.length >= 4),
    );
    return [...others]
      .sort((a, b) => {
        const score = (item: LiveStreamListItem) => {
          const text = (item.title_en || item.title || "").toLowerCase();
          let overlap = 0;
          tokens.forEach((t) => { if (text.includes(t)) overlap += 1; });
          return overlap * 1000 + qualityRank(item.quality_label);
        };
        return score(b) - score(a);
      })
      .slice(0, 8);
  })();

  if (!id) return <Layout><div className="min-h-screen bg-background" /></Layout>;
  if (isLoading) return <Layout><SkeletonDetailPage /></Layout>;

  const stream = healedStream ?? data?.stream;

  // Self-healing: when every candidate fails (dead token, CDN hiccup),
  // re-resolve with a cache-bypassing request and remount the player with
  // the fresh manifest.
  const handleExhausted = async () => {
    if (healing || !id) return;
    setHealing(true);
    try {
      const { stream: fresh } = await resolveStream(id, true);
      setHealedStream(fresh);
      setRetryNonce((n) => n + 1);
    } catch {
      // stay on the error screen
    } finally {
      setHealing(false);
    }
  };

  // Manifest goes through the media proxy: same-origin, CORS-safe, and the
  // proxy rewrites segment + EXT-X-KEY URIs back through itself.
  // Once the server-side remux is ready we play THAT instead — it's our own
  // clean, silence-filled HLS served straight from disk (no proxy, no origin
  // stalls, no audio holes), so it's used directly same-origin.
  const hlsCandidates = remuxUrl
    ? [remuxUrl]
    : stream?.m3u8_url
      ? [`/api/media?url=${encodeURIComponent(stream.m3u8_url)}`]
      : [];

  return (
    <Layout>
      <div className="min-h-screen bg-background text-foreground pb-20">
        <div className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8 pt-6">
          <div className="flex items-center justify-between gap-4 mb-4">
            <Link href="/live">
              <span className="inline-flex items-center gap-1.5 text-xs sm:text-sm font-medium text-muted-foreground hover:text-amber-400 transition-colors cursor-pointer">
                <ArrowLeft size={15} /> Back to Watch Live
              </span>
            </Link>
            <div className="flex items-center gap-2">
              {netInfo ? (
                <span
                  title="Cloudflare edge cache status of the playlist (Server-Timing)"
                  className={`inline-flex items-center gap-1 text-[10px] font-bold uppercase tracking-wider px-1.5 py-0.5 rounded border ${
                    netInfo.where === "edge"
                      ? "bg-emerald-500/15 text-emerald-400 border-emerald-500/40"
                      : "bg-amber-500/15 text-amber-400 border-amber-500/40"
                  }`}
                >
                  {netInfo.where === "edge" ? "Edge" : "Origin"}
                  {netInfo.ms != null ? ` · ${netInfo.ms}ms` : ""}
                </span>
              ) : null}
              {stream?.live ? (
                <span className="inline-flex items-center gap-1 text-[10px] font-bold uppercase tracking-wider px-1.5 py-0.5 rounded bg-red-500/20 text-red-400 border border-red-500/40">
                  <WifiHigh size={11} weight="bold" />
                  Live
                </span>
              ) : null}
            </div>
          </div>

          {isError || !stream ? (
            <div className="text-center py-24">
              <MonitorPlay size={40} className="mx-auto text-muted-foreground/40 mb-4" />
              <p className="text-muted-foreground mb-4">
                Couldn't resolve this stream. The token may have expired.
              </p>
              <button
                onClick={() => { setRetryNonce((n) => n + 1); setHealedStream(null); void refetch(); }}
                disabled={isFetching || healing}
                className="px-4 py-2 rounded-xl text-sm font-semibold bg-primary text-primary-foreground disabled:opacity-50"
              >
                {isFetching || healing ? "Retrying…" : "Retry"}
              </button>
            </div>
          ) : hlsCandidates.length > 0 ? (
            <div className="relative aspect-video w-full max-h-[72vh] mx-auto bg-black rounded-2xl overflow-hidden shadow-2xl border border-border/40">
              <HlsVideoPlayer
                key={`live-${stream.id}-${retryNonce}`}
                candidates={hlsCandidates}
                startAt={remuxUrl ? swapTimeRef.current : undefined}
                poster={stream.poster_url
                  ? `/api/live/thumb?url=${encodeURIComponent(stream.poster_url)}&w=1280`
                  : undefined}
                autoPlay
                live={stream.live}
                onExhausted={() => void handleExhausted()}
                onSegment={(where, ms) => setNetInfo({ where, ms })}
              />
            </div>
          ) : null}

          <h1 className="text-lg sm:text-xl font-bold tracking-tight mt-4 leading-snug">
            {stream ? stream.title_en || `Live stream #${stream.id}` : ""}
          </h1>

          {recommendedStreams.length > 0 && (
            <section className="mt-10">
              <div className="flex items-center justify-between mb-4">
                <h2 className="text-base sm:text-lg font-bold tracking-tight inline-flex items-center gap-2">
                  <MonitorPlay size={18} className="text-red-400" />
                  More Live Now
                </h2>
                <Link href="/live">
                  <span className="text-xs font-medium text-muted-foreground hover:text-amber-400 transition-colors cursor-pointer">
                    View all
                  </span>
                </Link>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4">
                {recommendedStreams.map((item) => {
                  const thumb = item.has_frame
                    ? `/api/live/live-thumb/${item.id}?tick=${thumbTick}`
                    : item.thumbnail_url
                      ? `/api/live/thumb?url=${encodeURIComponent(item.thumbnail_url)}&w=640`
                      : "";
                  return (
                    <Link key={item.id} href={`/live/${item.id}`}>
                      <div className="group rounded-xl overflow-hidden bg-card border border-border hover:border-red-500/50 transition-colors cursor-pointer">
                        <div className="relative aspect-video bg-black overflow-hidden">
                          {thumb ? (
                            <img
                              src={thumb}
                              alt={item.title_en || item.title}
                              loading="lazy"
                              className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                            />
                          ) : null}
                          <span className="absolute top-2 left-2 inline-flex items-center gap-1 text-[10px] font-bold uppercase tracking-wider px-1.5 py-0.5 rounded bg-red-600/90 text-white">
                            <WifiHigh size={10} weight="bold" />
                            Live
                          </span>
                          {item.quality_label && (
                            <span className="absolute bottom-2 right-2 text-[10px] font-semibold px-1.5 py-0.5 rounded bg-black/75 text-white">
                              {item.quality_label}
                            </span>
                          )}
                        </div>
                        <div className="p-2.5">
                          <p className="text-xs font-medium leading-snug line-clamp-2 text-foreground group-hover:text-amber-400 transition-colors">
                            {item.title_en || item.title || `Live stream #${item.id}`}
                          </p>
                        </div>
                      </div>
                    </Link>
                  );
                })}
              </div>
            </section>
          )}
        </div>
      </div>
    </Layout>
  );
}

export default LiveWatch;
