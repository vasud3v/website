import { useMemo, useState } from "react";
import { Eye, FilmStrip, Heart, Play } from "@phosphor-icons/react";
import { ClipPlayerModal } from "@/components/ClipPlayerModal";
import { ReportClipDialog, type ReportableClip } from "@/components/ReportClipDialog";
import {
  buildClipMirrors,
  clipKindLabel,
  formatClipViews,
  type PerformerClip,
} from "@/lib/clips";
import { proxyUrl } from "@/lib/proxy-url";
import { formatDuration } from "@/lib/formatters";
import { cn } from "@/lib/utils";

interface PerformerClipsGalleryProps {
  clips: PerformerClip[];
  username: string;
  className?: string;
}

/**
 * Performer profile gallery of ready multi-clips (spotlight + auto moments +
 * user clips + showreels). Cards open the shared modal player with mirror
 * fallback, view counting, sharing, reporting, and a deep link to the source
 * recording at the clip's start timestamp.
 */
export function PerformerClipsGallery({ clips, username, className }: PerformerClipsGalleryProps) {
  const [active, setActive] = useState<PerformerClip | null>(null);
  const [reportClip, setReportClip] = useState<ReportableClip | null>(null);
  const [viewOverrides, setViewOverrides] = useState<Record<string, number>>({});
  const [likeOverrides, setLikeOverrides] = useState<Record<string, { liked: boolean; count: number }>>({});

  const playable = useMemo(() => clips.filter((clip) => buildClipMirrors(clip).length > 0), [clips]);

  const activeClip = useMemo(() => {
    if (!active) return null;
    const override = likeOverrides[active.id];
    return override
      ? { ...active, liked_by_me: override.liked, like_count: override.count }
      : active;
  }, [active, likeOverrides]);

  if (playable.length === 0) return null;

  return (
    <section className={cn("space-y-3", className)} aria-label={`${username} clips`}>
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <h2 className="flex items-center gap-2 text-xs uppercase tracking-[0.25em] text-muted-foreground font-semibold">
          <FilmStrip size={14} weight="duotone" className="text-amber-400" />
          Clips
          <span className="text-[11px] normal-case tracking-normal text-muted-foreground/50 font-normal">
            {playable.length}
          </span>
        </h2>
        <span className="text-[11px] text-muted-foreground/50">
          Short moments cut from {username}&apos;s broadcasts
        </span>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3">
        {playable.map((clip) => {
          const poster = clip.thumb_url ? proxyUrl(clip.thumb_url) : null;
          const startLabel = clip.start_sec > 0 ? `@ ${formatDuration(Math.floor(clip.start_sec))}` : null;
          const views = viewOverrides[clip.id] ?? clip.view_count;
          const likes = likeOverrides[clip.id]?.count ?? clip.like_count;
          return (
            <button
              key={clip.id}
              type="button"
              onClick={() => setActive(clip)}
              aria-label={`Play ${clipKindLabel(clip)} clip, ${formatDuration(Math.round(clip.duration_sec))}, ${views} views, ${likes} likes`}
              className="group relative block w-full aspect-video rounded-lg overflow-hidden bg-black ring-1 ring-white/10 hover:ring-amber-400/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary transition-all cursor-pointer"
            >
              {poster ? (
                <img
                  src={poster}
                  alt=""
                  loading="lazy"
                  decoding="async"
                  referrerPolicy="no-referrer"
                  className="absolute inset-0 w-full h-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
                />
              ) : (
                <span className="absolute inset-0 flex items-center justify-center bg-secondary">
                  <FilmStrip size={26} weight="duotone" className="text-muted-foreground/30" />
                </span>
              )}
              <span className="absolute inset-0 bg-gradient-to-t from-black/75 via-black/0 to-black/25" />

              <span className="absolute top-1.5 left-1.5 z-10 px-1.5 py-0.5 rounded bg-black/70 backdrop-blur-sm border border-white/10 text-[10px] font-semibold text-amber-300">
                {clipKindLabel(clip)}
              </span>

              <span className="absolute top-1.5 right-1.5 z-10 inline-flex items-center gap-1.5 px-1.5 py-0.5 rounded bg-black/70 backdrop-blur-sm border border-white/10 text-[10px] font-medium text-white/85 tabular-nums">
                <span className="inline-flex items-center gap-1">
                  <Eye size={11} weight="regular" className="text-white/65" />
                  {formatClipViews(views)}
                </span>
                <span className="inline-flex items-center gap-1">
                  <Heart size={11} weight="regular" className="text-rose-300/80" />
                  {formatClipViews(likes)}
                </span>
              </span>

              <span className="absolute inset-0 z-10 flex items-center justify-center">
                <span className="w-9 h-9 rounded-full bg-black/65 group-hover:bg-amber-400 group-hover:text-black text-white flex items-center justify-center backdrop-blur-sm border border-white/15 transition-colors">
                  <Play size={14} weight="fill" />
                </span>
              </span>

              <span className="absolute bottom-1.5 right-1.5 z-10 px-1.5 py-0.5 rounded bg-black/75 border border-white/10 text-[10px] font-semibold text-white tabular-nums">
                {formatDuration(Math.round(clip.duration_sec))}
              </span>
              {startLabel && (
                <span className="absolute bottom-1.5 left-1.5 z-10 px-1.5 py-0.5 rounded bg-black/60 text-[10px] font-medium text-white/80 tabular-nums">
                  {startLabel}
                </span>
              )}
            </button>
          );
        })}
      </div>

      <ClipPlayerModal
        clip={activeClip}
        onClose={() => setActive(null)}
        onReport={(clip) => {
          setReportClip({ id: clip.id, performer_username: clip.performer_username });
          setActive(null);
        }}
        onViewCount={(clipId, count) =>
          setViewOverrides((current) => ({ ...current, [clipId]: count }))
        }
        onLikeChange={(clipId, liked, count) =>
          setLikeOverrides((current) => ({ ...current, [clipId]: { liked, count } }))
        }
      />

      <ReportClipDialog
        clip={reportClip}
        open={!!reportClip}
        onOpenChange={(open) => {
          if (!open) setReportClip(null);
        }}
      />
    </section>
  );
}
