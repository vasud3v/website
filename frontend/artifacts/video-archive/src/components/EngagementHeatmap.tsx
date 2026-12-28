import { useEffect, useMemo, useState } from "react";
import { Fire, ChatCircleDots, Eye, Sparkle } from "@phosphor-icons/react";
import { formatDuration } from "@/lib/formatters";
import { cn } from "@/lib/utils";

interface EngagementBucket {
  t: number;
  tip_tokens?: number;
  unique_tippers?: number;
  unique_chatters?: number;
  msg_count?: number;
  emoji_count?: number;
  hype_score?: number;
  goal_hit?: boolean;
  viewers?: number;
}

interface EngagementHeatmapProps {
  filename?: string | null;
  durationSec?: number | null;
  activeSec?: number;
  highlightStartSec?: number | null;
  onJump: (sec: number) => void;
  className?: string;
}

interface TopMoment {
  sec: number;
  score: number;
  kind: "tip" | "chat" | "viewers";
  label: string;
}

function scoreBucket(b: EngagementBucket, maxViewers: number): { score: number; kind: TopMoment["kind"] } {
  const tipScore = (b.tip_tokens ?? 0) * (1 + 0.5 * (b.unique_tippers ?? 0)) + (b.goal_hit ? 500 : 0);
  const chatScore =
    (b.unique_chatters ?? 0) * 20 +
    (b.msg_count ?? 0) * 8 +
    (b.emoji_count ?? 0) * 12 +
    (b.hype_score ?? 0) * 16;
  const viewerScore = maxViewers > 0 ? ((b.viewers ?? 0) / maxViewers) * 100 : 0;

  if (tipScore > 0 && tipScore >= chatScore && tipScore >= viewerScore) {
    return { score: tipScore + chatScore * 0.25 + viewerScore * 0.1, kind: "tip" };
  }
  if (chatScore > 0 && chatScore >= viewerScore) {
    return { score: chatScore + viewerScore * 0.1, kind: "chat" };
  }
  return { score: viewerScore, kind: "viewers" };
}

function buildTopMoments(buckets: EngagementBucket[], maxCount = 4): TopMoment[] {
  if (buckets.length === 0) return [];
  const maxViewers = buckets.reduce((m, b) => Math.max(m, b.viewers ?? 0), 0);

  const scored = buckets
    .map((b) => {
      const { score, kind } = scoreBucket(b, maxViewers);
      return {
        sec: Math.max(0, b.t - (kind === "tip" || kind === "chat" ? 10 : 0)),
        score,
        kind,
        label:
          b.goal_hit
            ? "Goal hit"
            : kind === "tip"
              ? "Tip spike"
              : kind === "chat"
                ? (b.hype_score ?? 0) >= 6 || (b.emoji_count ?? 0) >= 5
                  ? "Hype burst"
                  : "Chat burst"
                : "Peak viewers",
      };
    })
    .filter((m) => m.score > 0)
    .sort((a, b) => b.score - a.score);

  // Pick well-spaced peaks (at least 45s apart) so pills never cluster together.
  const picked: TopMoment[] = [];
  for (const cand of scored) {
    if (picked.length >= maxCount) break;
    if (picked.some((p) => Math.abs(p.sec - cand.sec) < 45)) continue;
    picked.push(cand);
  }
  return picked.sort((a, b) => a.sec - b.sec);
}

/**
 * Compact Recu.me/YouTube-style engagement sparkline + clickable Top Moments
 * pills powered directly by public.recording_engagement (zero extra encoding).
 */
export function EngagementHeatmap({
  filename,
  durationSec,
  activeSec = 0,
  highlightStartSec,
  onJump,
  className,
}: EngagementHeatmapProps) {
  const [buckets, setBuckets] = useState<EngagementBucket[]>([]);

  useEffect(() => {
    const clean = filename?.trim();
    if (!clean) {
      setBuckets([]);
      return;
    }
    const baseUrl = (import.meta.env.VITE_SUPABASE_URL as string | undefined)?.replace(/\/+$/, "");
    const anonKey = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined;
    if (!baseUrl || !anonKey) return;

    const ac = new AbortController();
    fetch(
      `${baseUrl}/rest/v1/recording_engagement?select=buckets&filename=eq.${encodeURIComponent(clean)}&limit=1`,
      {
        headers: { apikey: anonKey, Authorization: `Bearer ${anonKey}` },
        signal: ac.signal,
      },
    )
      .then((res) => (res.ok ? res.json() : []))
      .then((rows: Array<{ buckets?: EngagementBucket[] }>) => {
        const list = Array.isArray(rows) && Array.isArray(rows[0]?.buckets) ? rows[0].buckets : [];
        setBuckets(list);
      })
      .catch(() => {
        // Non-fatal: hide heatmap if unreachable
      });
    return () => ac.abort();
  }, [filename]);

  const bars = useMemo(() => {
    if (buckets.length < 2) return [];
    const maxViewers = buckets.reduce((m, b) => Math.max(m, b.viewers ?? 0), 0);
    const totalDur = Math.max(
      durationSec ?? 0,
      buckets[buckets.length - 1].t + 10,
      1,
    );
    const values = buckets.map((b) => ({
      t: b.t,
      v: scoreBucket(b, maxViewers).score,
    }));
    const maxV = values.reduce((m, x) => Math.max(m, x.v), 1);
    return values.map((x) => ({
      t: x.t,
      pct: Math.min(100, Math.max(0, (x.t / totalDur) * 100)),
      height: Math.max(12, Math.round((x.v / maxV) * 100)),
    }));
  }, [buckets, durationSec]);

  const topMoments = useMemo(() => buildTopMoments(buckets, 4), [buckets]);

  if (bars.length === 0 && topMoments.length === 0) return null;

  return (
    <div
      className={cn(
        "rounded-lg border border-border/50 bg-secondary/40 px-3 py-2 space-y-2",
        className,
      )}
    >
      <div className="flex items-center justify-between gap-2 text-[11px] flex-wrap">
        <div className="flex items-center gap-2">
          <span className="inline-flex items-center gap-1.5 font-semibold text-amber-400">
            <Sparkle size={13} weight="fill" />
            Top moments
          </span>
          {highlightStartSec != null && highlightStartSec > 0 && (
            <button
              type="button"
              onClick={() => onJump(highlightStartSec)}
              className="inline-flex items-center gap-1 h-5 px-2 rounded-full bg-amber-400/15 border border-amber-400/40 text-amber-300 hover:bg-amber-400/25 text-[10px] font-semibold cursor-pointer tabular-nums"
            >
              Spotlight · {formatDuration(highlightStartSec)}
            </button>
          )}
        </div>
        <span className="text-muted-foreground/80">Click a spike to jump</span>
      </div>

      {bars.length > 0 && (
        <div
          className="relative flex items-end gap-[2px] h-7 w-full overflow-hidden rounded-sm bg-black/25 px-1 pt-1"
          aria-label="Engagement timeline"
        >
          {bars.map((bar) => (
            <button
              key={bar.t}
              type="button"
              onClick={() => onJump(Math.max(0, bar.t - 5))}
              title={`Jump to ${formatDuration(bar.t)}`}
              style={{ height: `${bar.height}%` }}
              className={cn(
                "flex-1 min-w-[2px] rounded-t-[2px] transition-colors cursor-pointer",
                Math.abs(bar.t - activeSec) <= 10
                  ? "bg-amber-300"
                  : "bg-amber-500/45 hover:bg-amber-400/90",
              )}
            />
          ))}
        </div>
      )}

      {topMoments.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {topMoments.map((m) => (
            <button
              key={`${m.kind}-${m.sec}`}
              type="button"
              onClick={() => onJump(m.sec)}
              className={cn(
                "inline-flex items-center gap-1.5 h-6 px-2.5 rounded-full border text-[11px] font-medium transition-colors cursor-pointer tabular-nums",
                Math.abs(activeSec - m.sec) <= 5
                  ? "border-amber-400 bg-amber-400/20 text-amber-200"
                  : "border-border/70 bg-background/60 text-foreground/85 hover:border-amber-400/60 hover:text-amber-300",
              )}
            >
              {m.kind === "tip" ? (
                <Fire size={11} weight="fill" className="text-amber-400" />
              ) : m.kind === "chat" ? (
                <ChatCircleDots size={11} weight="fill" className="text-sky-400" />
              ) : (
                <Eye size={11} weight="fill" className="text-emerald-400" />
              )}
              <span>{formatDuration(m.sec)}</span>
              <span className="text-muted-foreground hidden sm:inline">· {m.label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
