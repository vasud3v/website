import { Fragment, useEffect } from "react";
import { Link, useLocation } from "wouter";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTrackedMutation } from "@/contexts/SyncStatusContext";
import { Layout } from "@/components/Layout";
import { AdLeaderboard } from "@/components/ads/AdLeaderboard";
import { VideoCard } from "@/components/VideoCard";
import { AdGridCard } from "@/components/ads/AdGridCard";
import { isAdCard } from "@/lib/ad-creatives";
import { useAuth } from "@/contexts/AuthContext";
import { userApi, parseCloudItem, cloudItemToRecording } from "@/lib/user-api";
import { CloudSyncIndicator } from "@/components/CloudSyncIndicator";
import { useRecentlyWatched } from "@/hooks/use-recently-watched";
import { usePreloadRecordings } from "@/hooks/use-preload-recordings";
import { setQueue, shuffleQueueItems, toQueueItem, type QueueItem } from "@/lib/play-queue";
import { trackActivity } from "@/lib/rum";
import { Clock, Trash, Queue, Play, Shuffle } from "@phosphor-icons/react";


export default function WatchLater() {
  const { user, loading } = useAuth();
  const [, setLocation] = useLocation();
  const queryClient = useQueryClient();

  useEffect(() => {
    if (!loading && !user) setLocation("/login");
  }, [user, loading, setLocation]);

  const { data: cloudItems = [], isLoading } = useQuery({
    queryKey: ["user", "watch-later"],
    queryFn: () => userApi.getWatchLater(),
    enabled: !!user,
  });

  const recentlyWatched = useRecentlyWatched();

  const removeCloud = useTrackedMutation({
    mutationFn: (id: string) => userApi.removeWatchLater(id),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["user", "watch-later"] }),
  });

  const clearCloud = useTrackedMutation({
    mutationFn: () => userApi.clearWatchLater(),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["user", "watch-later"] }),
  });

  const handleRemove = (id: string) => {
    removeCloud.mutate(id);
  };

  const handleClearAll = () => {
    if (!confirm("Clear entire watch later queue? This cannot be undone.")) return;
    clearCloud.mutate();
  };

  /** Usable queue items for the watch-later list (invalid shapes dropped). */
  const listItems = (): QueueItem[] =>
    cloudItems.map((it) => toQueueItem(parseCloudItem(it))).filter((it): it is QueueItem => it !== null);

  /**
   * Start playback from a list of items. Marks the arrival as queue-driven
   * (vauto) so the player auto-starts — same continuous-playback contract as
   * the Playlists page.
   */
  const startQueue = (title: string, items: QueueItem[], startIndex = 0) => {
    setQueue(title, items);
    sessionStorage.setItem("vauto", items[startIndex].id);
    window.scrollTo({ top: 0, behavior: "auto" });
    setLocation(`/video/${encodeURIComponent(items[startIndex].id)}`);
  };

  /** Queue the whole watch-later list and start from the first recording. */
  const handlePlayAll = () => {
    const queueItems = listItems();
    if (queueItems.length === 0) return;
    trackActivity("playlist_start", { meta: { mix: "watch-later", count: queueItems.length, index: 0, order: "sequential" } });
    startQueue("Watch Later", queueItems);
  };

  /** Shuffle the whole list and start from a random recording. */
  const handleShuffle = () => {
    const queueItems = listItems();
    if (queueItems.length === 0) return;
    const startId = queueItems[Math.floor(Math.random() * queueItems.length)].id;
    const shuffled = shuffleQueueItems(queueItems, startId);
    trackActivity("playlist_start", { meta: { mix: "watch-later", count: shuffled.length, index: 0, order: "shuffle" } });
    startQueue("Watch Later", shuffled);
  };

  // Warm thumbnails, sprites, and animated previews for every queued recording
  // the moment the page has them — hovering any card later is instant.
  usePreloadRecordings(cloudItems.map(parseCloudItem));

  if (!user) return null;
  const queue = cloudItems.map(parseCloudItem);

  return (
    <Layout>
      <div className="container mx-auto px-4 sm:px-6 py-8 max-w-7xl">
        <div className="flex items-center justify-between mb-8 pb-6 border-b border-border/40">
          <div>
            <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground mb-2">
              <Clock size={15} weight="duotone" className="text-primary" />
              <span>Watch Later</span>
            </div>
            <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-foreground">Watch Later</h1>
            <p className="text-sm text-muted-foreground mt-2">
              {queue.length} recording{queue.length !== 1 ? "s" : ""} queued
              <CloudSyncIndicator compact />
            </p>
          </div>
          {queue.length > 0 && (
            <div className="flex items-center gap-2">
              <button
                onClick={handleShuffle}
                className="inline-flex items-center gap-1.5 h-8 px-2.5 text-xs font-medium border border-border/50 text-muted-foreground hover:border-primary/40 hover:text-primary transition-all rounded-lg"
                title="Shuffle play"
              >
                <Shuffle size={14} weight="regular" />
                <span className="hidden sm:inline">Shuffle</span>
              </button>
              <button
                onClick={handlePlayAll}
                className="inline-flex items-center gap-1.5 h-8 px-3 text-xs font-semibold border border-primary/30 text-primary hover:border-primary/60 transition-all rounded-lg"
              >
                <Play size={14} weight="fill" />
                Play all
              </button>
              <button
                onClick={handleClearAll}
                className="inline-flex items-center gap-1.5 h-8 px-3 text-xs text-muted-foreground/50 hover:text-destructive border border-border/40 hover:border-destructive/30 rounded-lg transition-all"
              >
                <Trash size={14} weight="regular" />
                Clear queue
              </button>
            </div>
          )}
        </div>

        {/* Top ad — 728×90 / 468×60 / 300×100 */}
        <AdLeaderboard className="mb-8" />

        {isLoading ? (
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3 sm:gap-4">
            {[...Array(10)].map((_, i) => (
              <div key={i} className="aspect-video bg-secondary/30 animate-pulse rounded-lg" />
            ))}
          </div>
        ) : queue.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-24 text-center border border-border/30 rounded-2xl bg-secondary/10 animate-fade-in-up">
            <div className="w-14 h-14 rounded-full bg-secondary/50 flex items-center justify-center mb-4">
              <Queue size={28} weight="duotone" className="text-muted-foreground/30" />
            </div>
            <p className="text-sm font-medium text-muted-foreground mb-1">Queue is empty</p>
            <p className="text-xs text-muted-foreground/40 mb-6 max-w-xs">
              Add recordings to watch later from any video page to build your queue.
            </p>
            <Link href="/browse" className="inline-flex items-center gap-1.5 h-9 px-4 text-xs font-medium text-primary hover:text-primary/80 border border-primary/20 hover:border-primary/40 rounded-lg transition-colors">
              Browse recordings →
            </Link>
          </div>
        ) : (
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3 sm:gap-4">
            {queue.map((rec, index) => (
              <Fragment key={rec.id}>
                <div className="relative group/card animate-fade-in-up" style={{ animationDelay: `${index * 20}ms` }}>
                  <div className="absolute top-2 left-2 z-10 w-6 h-6 rounded-lg border border-primary/40 text-primary text-[10px] font-bold flex items-center justify-center">
                    {index + 1}
                  </div>
                  <VideoCard
                    recording={cloudItemToRecording(rec)}
                    showRemove
                    onRemove={() => handleRemove(rec.id)}
                    isWatched={recentlyWatched.has(rec.id)}
                  />
                </div>
                {isAdCard(queue, index) && <AdGridCard />}
              </Fragment>
            ))}
          </div>
        )}
      </div>
    </Layout>
  );
}

// asset-cache-bust: 2026-11-25T2 (poisoned /assets/* immutable entries)

if (typeof window !== "undefined") { (window as unknown as { __chunkBuilds?: Record<string, number> }).__chunkBuilds = { b2: 1 }; }
