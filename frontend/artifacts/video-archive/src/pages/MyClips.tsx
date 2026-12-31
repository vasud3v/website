import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "wouter";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Layout } from "@/components/Layout";
import { AdLeaderboard } from "@/components/ads/AdLeaderboard";
import { AdBanner } from "@/components/ads/AdBanner";
import { Skeleton } from "@/components/ui/skeleton";
import { useAuth } from "@/contexts/AuthContext";
import { userApi, type UserClip } from "@/lib/user-api";
import { buildClipMirrors } from "@/lib/clips";
import { proxyUrl } from "@/lib/proxy-url";
import { formatRelativeTime } from "@/lib/formatters";
import { formatTimecode } from "@/lib/timecode";
import { toast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";
import {
  ArrowClockwise,
  ArrowLeft,
  ArrowSquareOut,
  CircleNotch,
  FilmStrip,
  Play,
  Scissors,
  Trash,
  WarningCircle,
  X,
} from "@phosphor-icons/react";

const STATUS_STYLES: Record<string, { label: string; className: string }> = {
  queued: { label: "Queued", className: "border-sky-400/40 bg-sky-400/15 text-sky-300" },
  processing: { label: "Processing", className: "border-amber-400/40 bg-amber-400/15 text-amber-300" },
  ready: { label: "Ready", className: "border-emerald-400/40 bg-emerald-400/15 text-emerald-300" },
  failed: { label: "Failed", className: "border-rose-400/40 bg-rose-500/15 text-rose-300" },
};

function isPending(clip: UserClip): boolean {
  return clip.status === "queued" || clip.status === "processing";
}

function clipPoster(clip: UserClip): string | null {
  return proxyUrl(clip.thumb_url) ?? proxyUrl(clip.recording?.thumbnail_url ?? null);
}

function StatusBadge({ status }: { status: string }) {
  const style = STATUS_STYLES[status] ?? {
    label: status || "Unknown",
    className: "border-white/20 bg-black/60 text-white/80",
  };
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-semibold backdrop-blur-sm",
        style.className,
      )}
    >
      {status === "queued" || status === "processing" ? (
        <CircleNotch size={10} weight="bold" className="animate-spin" />
      ) : null}
      {style.label}
    </span>
  );
}

export default function MyClips() {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [active, setActive] = useState<UserClip | null>(null);
  const [mirrorIdx, setMirrorIdx] = useState(0);
  const closeRef = useRef<HTMLButtonElement>(null);

  const {
    data: clips = [],
    isLoading,
    isError,
    error: clipsError,
    refetch,
    isFetching,
  } = useQuery<UserClip[]>({
    queryKey: ["user", "clips"],
    queryFn: async () => (await userApi.getMyClips()).clips,
    enabled: !!user,
    staleTime: 10_000,
    refetchInterval: (query) => {
      const rows = query.state.data;
      return rows?.some(isPending) ? 5_000 : false;
    },
  });

  const activeUrls = useMemo(() => buildClipMirrors(active), [active]);
  const activeUrl = active ? activeUrls[mirrorIdx] ?? null : null;

  useEffect(() => {
    setMirrorIdx(0);
  }, [active?.id]);

  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setActive(null);
    };
    window.addEventListener("keydown", onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    closeRef.current?.focus();
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = prevOverflow;
    };
  }, [active]);

  const handleDelete = async (clip: UserClip) => {
    if (
      typeof window !== "undefined" &&
      !window.confirm("Delete this clip? This cannot be undone.")
    ) {
      return;
    }
    setDeletingId(clip.id);
    try {
      await userApi.deleteClip(clip.id);
      queryClient.setQueryData<UserClip[]>(["user", "clips"], (old) =>
        old ? old.filter((row) => row.id !== clip.id) : old,
      );
      void queryClient.invalidateQueries({ queryKey: ["user", "clips"] });
      if (active?.id === clip.id) setActive(null);
      toast({ title: "Clip deleted" });
    } catch (err) {
      toast({
        title: "Failed to delete clip",
        description: err instanceof Error ? err.message : "Try again.",
        variant: "destructive",
      });
    } finally {
      setDeletingId(null);
    }
  };

  if (!user) return null;

  const pendingCount = clips.filter(isPending).length;

  return (
    <Layout>
      <div className="container mx-auto px-4 sm:px-6 py-8 max-w-6xl">
        <div className="flex items-start justify-between gap-4 mb-8">
          <div>
            <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground mb-2">
              <Scissors size={14} weight="duotone" className="text-primary" />
              <span>My Clips</span>
            </div>
            <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-foreground">
              My Clips
            </h1>
            <p className="text-sm text-muted-foreground mt-2 max-w-xl">
              Short moments you cut from recordings. Ready clips play here and appear on the
              performer&apos;s page.
              {pendingCount > 0 ? ` ${pendingCount} clip${pendingCount === 1 ? "" : "s"} in progress.` : ""}
            </p>
          </div>
          <Link
            href="/browse"
            className="inline-flex items-center gap-1.5 h-9 px-4 text-xs font-medium border border-primary/30 text-primary hover:border-primary/60 transition-colors shrink-0 rounded-lg"
          >
            <FilmStrip size={14} />
            Browse recordings
          </Link>
        </div>

        <AdLeaderboard className="mb-8" />

        {isLoading ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {Array.from({ length: 6 }).map((_, i) => (
              <div key={i} className="rounded-xl border border-border/40 overflow-hidden">
                <Skeleton className="w-full aspect-video rounded-none" />
                <div className="p-3 space-y-2">
                  <Skeleton className="h-3.5 w-2/3" />
                  <Skeleton className="h-3 w-1/2" />
                </div>
              </div>
            ))}
          </div>
        ) : isError ? (
          <div className="py-20 text-center border border-border/30 rounded-xl bg-card/50">
            <WarningCircle size={34} weight="duotone" className="text-destructive/60 mx-auto mb-3" />
            <p className="text-sm font-medium text-foreground">Couldn&apos;t load your clips.</p>
            <p className="text-xs text-muted-foreground/70 mt-1 mb-4 max-w-sm mx-auto">
              {clipsError instanceof Error ? clipsError.message : "Please try again in a moment."}
            </p>
            <button
              type="button"
              onClick={() => void refetch()}
              className="inline-flex items-center gap-1.5 h-9 px-4 text-xs font-medium border border-primary/30 text-primary hover:border-primary/60 rounded-lg transition-colors cursor-pointer"
            >
              <ArrowClockwise size={13} weight="bold" />
              Try again
            </button>
          </div>
        ) : clips.length === 0 ? (
          <div className="py-20 text-center border border-border/30 rounded-xl bg-card/50">
            <div className="w-14 h-14 rounded-full bg-secondary/60 flex items-center justify-center mx-auto mb-4">
              <Scissors size={24} weight="duotone" className="text-muted-foreground/40" />
            </div>
            <h2 className="text-base font-bold text-foreground mb-1">No clips yet</h2>
            <p className="text-xs text-muted-foreground/70 mb-6 max-w-xs mx-auto">
              Open any recording and click Clip to save a 5–120 second moment.
            </p>
            <Link
              href="/browse"
              className="inline-flex items-center gap-1.5 h-9 px-4 text-xs font-semibold border border-primary/30 text-primary hover:border-primary/60 rounded-lg transition-colors"
            >
              <FilmStrip size={14} />
              Find something to clip
            </Link>
          </div>
        ) : (
          <>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              {clips.map((clip) => {
                const pending = isPending(clip);
                const failed = clip.status === "failed";
                const mirrors = buildClipMirrors(clip);
                const playable = clip.status === "ready" && mirrors.length > 0;
                const poster = clipPoster(clip);
                const startLabel = formatTimecode(clip.start_sec);
                const endLabel = formatTimecode(clip.start_sec + clip.duration_sec);
                const recordingHref = clip.recording_id
                  ? `/video/${encodeURIComponent(clip.recording_id)}${clip.start_sec > 0 ? `?t=${Math.floor(clip.start_sec)}` : ""}`
                  : null;
                return (
                  <article
                    key={clip.id}
                    className="group rounded-xl border border-border/50 bg-card overflow-hidden flex flex-col"
                  >
                    <div className="relative aspect-video bg-black">
                      {poster ? (
                        <img
                          src={poster}
                          alt=""
                          loading="lazy"
                          decoding="async"
                          referrerPolicy="no-referrer"
                          className="absolute inset-0 w-full h-full object-cover"
                        />
                      ) : (
                        <span className="absolute inset-0 flex items-center justify-center bg-secondary">
                          <FilmStrip size={28} weight="duotone" className="text-muted-foreground/30" />
                        </span>
                      )}

                      {playable && (
                        <button
                          type="button"
                          onClick={() => setActive(clip)}
                          aria-label={`Play clip from ${clip.performer_username}`}
                          className="absolute inset-0 z-10 flex items-center justify-center bg-gradient-to-t from-black/60 via-transparent to-black/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary cursor-pointer"
                        >
                          <span className="w-10 h-10 rounded-full bg-black/65 group-hover:bg-primary group-hover:text-primary-foreground text-white flex items-center justify-center backdrop-blur-sm border border-white/15 transition-colors">
                            <Play size={16} weight="fill" />
                          </span>
                        </button>
                      )}

                      {(pending || failed) && (
                        <div className="absolute inset-0 z-[5] flex flex-col items-center justify-center gap-2 bg-black/60 text-xs font-medium text-white/85">
                          {pending ? (
                            <>
                              <CircleNotch size={18} weight="bold" className="animate-spin text-amber-300" />
                              <span>{clip.status === "processing" ? "Cutting clip…" : "Queued…"}</span>
                            </>
                          ) : (
                            <>
                              <WarningCircle size={18} weight="duotone" className="text-rose-300" />
                              <span>Cut failed</span>
                            </>
                          )}
                        </div>
                      )}

                      <span className="absolute top-1.5 left-1.5 z-20">
                        <StatusBadge status={clip.status} />
                      </span>
                      <span className="absolute bottom-1.5 right-1.5 z-20 px-1.5 py-0.5 rounded bg-black/75 border border-white/10 text-[10px] font-semibold text-white tabular-nums">
                        {formatTimecode(Math.round(clip.duration_sec))}
                      </span>
                    </div>

                    <div className="p-3 flex-1 flex flex-col gap-2">
                      <div className="min-w-0">
                        <Link
                          href={`/performers/${encodeURIComponent(clip.performer_username)}`}
                          className="block text-sm font-semibold text-foreground hover:text-primary transition-colors truncate"
                        >
                          {clip.performer_username}
                        </Link>
                        <p className="text-[11px] text-muted-foreground truncate mt-0.5">
                          {clip.recording?.room_title || "User clip"}
                        </p>
                        <p className="text-[11px] text-muted-foreground/70 mt-1 tabular-nums">
                          {startLabel} → {endLabel}
                          {clip.created_at ? ` · ${formatRelativeTime(clip.created_at)}` : ""}
                        </p>
                      </div>

                      {pending && (
                        <p className="text-[11px] text-muted-foreground/70">
                          This list refreshes automatically while your clip is being cut.
                        </p>
                      )}

                      {failed && (
                        <p className="text-[11px] text-destructive/90 break-words">
                          {clip.error?.trim() || "The clip could not be cut. Try again from the recording."}
                        </p>
                      )}

                      <div className="mt-auto flex items-center justify-between gap-2 pt-2 border-t border-border/30">
                        {recordingHref ? (
                          <Link
                            href={recordingHref}
                            className="inline-flex items-center gap-1 text-[11px] font-medium text-primary hover:underline"
                          >
                            <ArrowLeft size={11} weight="bold" />
                            Open recording at {startLabel}
                          </Link>
                        ) : (
                          <span className="text-[11px] text-muted-foreground/50">Recording removed</span>
                        )}
                        <button
                          type="button"
                          onClick={() => void handleDelete(clip)}
                          disabled={deletingId === clip.id}
                          aria-label={`Delete clip from ${clip.performer_username}`}
                          title="Delete clip"
                          className="inline-flex items-center gap-1 h-7 px-2 rounded-md border border-border/50 text-[11px] font-medium text-muted-foreground hover:text-destructive hover:border-destructive/40 hover:bg-destructive/10 transition-colors cursor-pointer disabled:opacity-40 shrink-0"
                        >
                          {deletingId === clip.id ? (
                            <CircleNotch size={12} className="animate-spin" />
                          ) : (
                            <Trash size={12} weight="regular" />
                          )}
                          Delete
                        </button>
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>

            {isFetching && pendingCount > 0 && (
              <p className="sr-only" aria-live="polite">
                Refreshing clip statuses…
              </p>
            )}
          </>
        )}

        <div className="mt-10 flex justify-center">
          <AdBanner file="medium-rect-300x250" />
        </div>
      </div>

      {active && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 backdrop-blur-sm p-4 sm:p-8"
          onClick={() => setActive(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={`Clip player for ${active.performer_username}`}
            className="relative w-full max-w-3xl"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              ref={closeRef}
              type="button"
              onClick={() => setActive(null)}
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
                  poster={clipPoster(active) ?? undefined}
                  autoPlay
                  loop
                  playsInline
                  controls
                  preload="metadata"
                  onError={() => setMirrorIdx((i) => i + 1)}
                  className="w-full h-full object-contain"
                />
              ) : (
                <div className="w-full h-full flex flex-col items-center justify-center gap-2 text-white/60">
                  <FilmStrip size={30} weight="duotone" />
                  <span className="text-xs">Clip playback unavailable</span>
                </div>
              )}
            </div>

            <div className="mt-3 flex items-center justify-between gap-3 flex-wrap">
              <div className="min-w-0 flex items-center gap-2 text-xs text-white/70">
                <span className="text-white/90 font-semibold truncate">
                  {active.performer_username}
                </span>
                <span className="tabular-nums shrink-0">
                  {formatTimecode(active.start_sec)} →{" "}
                  {formatTimecode(active.start_sec + active.duration_sec)}
                </span>
              </div>
              {active.recording_id && (
                <Link
                  href={`/video/${encodeURIComponent(active.recording_id)}${active.start_sec > 0 ? `?t=${Math.floor(active.start_sec)}` : ""}`}
                  onClick={() => setActive(null)}
                  className="inline-flex items-center gap-1.5 h-7 px-3 rounded-md border border-primary/50 text-primary hover:bg-primary/10 hover:border-primary text-[11px] font-semibold transition-colors whitespace-nowrap"
                >
                  <ArrowSquareOut size={12} weight="bold" />
                  Watch source recording
                </Link>
              )}
            </div>
          </div>
        </div>
      )}
    </Layout>
  );
}
