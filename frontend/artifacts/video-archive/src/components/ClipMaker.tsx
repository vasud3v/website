import { useMemo, useState, type FormEvent } from "react";
import { Link } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import { CircleNotch, Scissors } from "@phosphor-icons/react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useAuth } from "@/contexts/AuthContext";
import { userApi } from "@/lib/user-api";
import {
  USER_CLIP_MAX_SECONDS,
  USER_CLIP_MIN_SECONDS,
  parseClipTimeInput,
  validateClipRange,
} from "@/lib/clip-range";
import { formatTimecode } from "@/lib/timecode";
import { toast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";

interface ClipMakerProps {
  recordingId: string;
  durationSec?: number | null;
  /** Last known seek position (e.g. from `?t=` / comment timecode clicks). */
  initialStartSec?: number | null;
  className?: string;
}

const DURATION_PRESETS = [10, 15, 30, 60] as const;
const DEFAULT_CLIP_SECONDS = 15;

/**
 * User clipmaker trigger + dialog for a video page. Lets a signed-in viewer
 * pick a 5–120 second range (start/end timecodes or plain seconds) and queues
 * a `user_clip` job via POST /api/user/clips.
 */
export function ClipMaker({
  recordingId,
  durationSec,
  initialStartSec,
  className,
}: ClipMakerProps) {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [startInput, setStartInput] = useState("0:00");
  const [endInput, setEndInput] = useState("0:15");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const total =
    typeof durationSec === "number" && Number.isFinite(durationSec) && durationSec > 0
      ? durationSec
      : null;
  const tooShort = total != null && total < USER_CLIP_MIN_SECONDS;
  const markerStart =
    typeof initialStartSec === "number" && Number.isFinite(initialStartSec) && initialStartSec > 0
      ? initialStartSec
      : null;

  const startValue = parseClipTimeInput(startInput);
  const endValue = parseClipTimeInput(endInput);
  const preview = useMemo(
    () => validateClipRange(startValue, endValue, total),
    [startValue, endValue, total],
  );

  if (!user) return null;

  const resetRange = () => {
    let start = markerStart != null ? Math.floor(markerStart) : 0;
    if (total != null) start = Math.min(start, Math.floor(Math.max(0, total - USER_CLIP_MIN_SECONDS)));
    const available = total != null ? Math.max(0, total - start) : DEFAULT_CLIP_SECONDS;
    const length = Math.max(
      USER_CLIP_MIN_SECONDS,
      Math.min(DEFAULT_CLIP_SECONDS, available || USER_CLIP_MIN_SECONDS),
    );
    const end = total != null ? Math.min(total, start + length) : start + length;
    setStartInput(formatTimecode(start));
    setEndInput(formatTimecode(end));
    setError(null);
  };

  const handleOpen = () => {
    resetRange();
    setOpen(true);
  };

  const handleUseMarker = () => {
    if (markerStart == null) return;
    let start = Math.floor(markerStart);
    if (total != null) start = Math.min(start, Math.floor(Math.max(0, total - USER_CLIP_MIN_SECONDS)));
    setStartInput(formatTimecode(start));
    const currentEnd = endValue;
    if (currentEnd == null || currentEnd <= start) {
      const end = total != null ? Math.min(total, start + DEFAULT_CLIP_SECONDS) : start + DEFAULT_CLIP_SECONDS;
      setEndInput(formatTimecode(end));
    }
    setError(null);
  };

  const handlePreset = (seconds: number) => {
    const start = startValue ?? 0;
    let end = start + seconds;
    if (total != null) end = Math.min(total, end);
    setEndInput(formatTimecode(end));
    setError(null);
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (submitting) return;
    if (tooShort) {
      setError(`This recording is shorter than ${USER_CLIP_MIN_SECONDS} seconds.`);
      return;
    }
    const range = validateClipRange(startValue, endValue, total);
    if (!range.ok) {
      setError(range.error);
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const created = await userApi.createClip({
        recording_id: recordingId,
        start_sec: range.value.startSec,
        duration_sec: range.value.durationSec,
      });
      void queryClient.invalidateQueries({ queryKey: ["user", "clips"] });
      setOpen(false);
      const startLabel = formatTimecode(range.value.startSec);
      const durationLabel = formatTimecode(range.value.durationSec);
      toast({
        title: "Clip queued",
        description: `${startLabel} + ${durationLabel} from ${created.clip.performer_username || "this recording"}. Track it in My Clips.`,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create clip. Try again.");
    } finally {
      setSubmitting(false);
    }
  };

  const barStart = startValue != null ? Math.max(0, startValue) : 0;
  const barEnd = endValue != null ? Math.max(barStart, endValue) : barStart;
  const showBar = total != null && total > 0;

  return (
    <>
      <button
        type="button"
        onClick={handleOpen}
        disabled={tooShort || !recordingId}
        className={cn(
          "inline-flex items-center gap-1.5 h-8 px-3 rounded-xl bg-black/40 border border-white/10 text-white/70 hover:text-white hover:border-white/20 text-xs font-medium transition-all cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed",
          className,
        )}
        title={
          tooShort
            ? `Recording is shorter than ${USER_CLIP_MIN_SECONDS}s`
            : "Create a clip from this recording"
        }
      >
        <Scissors size={15} weight="regular" />
        <span>Clip</span>
      </button>

      <Dialog
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) setError(null);
        }}
      >
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base">
              <Scissors size={17} weight="duotone" className="text-primary" />
              Create a clip
            </DialogTitle>
            <DialogDescription className="text-xs leading-relaxed">
              Choose a {USER_CLIP_MIN_SECONDS}–{USER_CLIP_MAX_SECONDS} second range from this
              recording. We&apos;ll cut it in the background and add it to{" "}
              <Link href="/my-clips" className="text-primary hover:underline" onClick={() => setOpen(false)}>
                My Clips
              </Link>
              .
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleSubmit} className="space-y-4 pt-2">
            <div className="grid grid-cols-2 gap-3">
              <label className="space-y-1.5 text-xs">
                <span className="font-medium text-foreground">Start time</span>
                <input
                  type="text"
                  inputMode="decimal"
                  value={startInput}
                  onChange={(e) => {
                    setStartInput(e.target.value);
                    setError(null);
                  }}
                  placeholder="0:30"
                  autoComplete="off"
                  spellCheck={false}
                  className="w-full h-9 rounded-lg border border-border/60 bg-secondary/40 px-3 text-sm font-mono tabular-nums text-foreground outline-none transition-colors focus:border-primary/60 focus:ring-2 focus:ring-primary/10"
                />
                <span className="block text-[10px] text-muted-foreground">
                  m:ss or seconds
                </span>
              </label>

              <label className="space-y-1.5 text-xs">
                <span className="font-medium text-foreground">End time</span>
                <input
                  type="text"
                  inputMode="decimal"
                  value={endInput}
                  onChange={(e) => {
                    setEndInput(e.target.value);
                    setError(null);
                  }}
                  placeholder="0:45"
                  autoComplete="off"
                  spellCheck={false}
                  className="w-full h-9 rounded-lg border border-border/60 bg-secondary/40 px-3 text-sm font-mono tabular-nums text-foreground outline-none transition-colors focus:border-primary/60 focus:ring-2 focus:ring-primary/10"
                />
                <span className="block text-[10px] text-muted-foreground">
                  {total != null ? `Recording is ${formatTimecode(total)}` : "Within recording"}
                </span>
              </label>
            </div>

            {markerStart != null && (
              <button
                type="button"
                onClick={handleUseMarker}
                className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-md border border-primary/30 text-primary hover:bg-primary/10 text-[11px] font-medium transition-colors cursor-pointer"
              >
                Use current marker ({formatTimecode(markerStart)})
              </button>
            )}

            <div className="space-y-1.5">
              <span className="text-xs font-medium text-foreground">Length</span>
              <div className="flex flex-wrap gap-1.5">
                {DURATION_PRESETS.map((seconds) => (
                  <button
                    key={seconds}
                    type="button"
                    onClick={() => handlePreset(seconds)}
                    className="h-7 px-2.5 rounded-md border border-border/60 text-[11px] font-medium text-muted-foreground hover:text-foreground hover:border-border transition-colors cursor-pointer tabular-nums"
                  >
                    {seconds}s
                  </button>
                ))}
              </div>
            </div>

            {showBar && (
              <div className="space-y-1.5">
                <div
                  className="relative h-2 rounded-full bg-secondary overflow-hidden"
                  aria-hidden="true"
                >
                  <div
                    className="absolute inset-y-0 rounded-full bg-primary/80"
                    style={{
                      left: `${Math.min(100, (barStart / total) * 100)}%`,
                      width: `${Math.min(100, Math.max(0, ((barEnd - barStart) / total) * 100))}%`,
                    }}
                  />
                </div>
                <div className="flex items-center justify-between text-[10px] text-muted-foreground tabular-nums">
                  <span>0:00</span>
                  <span>{formatTimecode(total)}</span>
                </div>
              </div>
            )}

            {preview.ok ? (
              <p className="text-[11px] text-muted-foreground">
                Clip:{" "}
                <span className="font-mono tabular-nums text-foreground">
                  {formatTimecode(preview.value.startSec)} →{" "}
                  {formatTimecode(preview.value.startSec + preview.value.durationSec)}
                </span>{" "}
                ({Math.round(preview.value.durationSec)}s)
              </p>
            ) : (
              <p className="text-[11px] text-amber-500" role="status">
                {preview.error}
              </p>
            )}

            {error && (
              <p
                role="alert"
                className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
              >
                {error}
              </p>
            )}

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setOpen(false)}
                disabled={submitting}
                className="h-9 px-3.5 rounded-lg border border-border/60 text-xs font-medium text-muted-foreground hover:text-foreground hover:border-border transition-colors cursor-pointer disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="inline-flex items-center gap-1.5 h-9 px-4 rounded-lg bg-primary text-primary-foreground text-xs font-semibold hover:bg-primary/90 transition-colors cursor-pointer disabled:opacity-50"
              >
                {submitting ? (
                  <>
                    <CircleNotch size={13} weight="bold" className="animate-spin" />
                    Queueing…
                  </>
                ) : (
                  <>
                    <Scissors size={13} weight="bold" />
                    Create clip
                  </>
                )}
              </button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
