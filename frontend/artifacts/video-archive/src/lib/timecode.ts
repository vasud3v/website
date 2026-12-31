export interface TimecodeTextSegment {
  type: "text";
  text: string;
}

export interface TimecodeLinkSegment {
  type: "timecode";
  text: string;
  seconds: number;
}

export type TimecodeSegment = TimecodeTextSegment | TimecodeLinkSegment;

export interface TimecodeExtractOptions {
  durationSec?: number | null;
  /** Reject timestamps beyond duration by more than this many seconds (default 1). */
  durationToleranceSec?: number;
}

const TIMECODE_SOURCE = String.raw`\d{1,3}:[0-5]\d(?::[0-5]\d)?`;

function isWordOrColon(ch: string | undefined): boolean {
  if (!ch) return false;
  return ch === ":" || ch === "_" || /[A-Za-z0-9]/.test(ch);
}

function parseParts(parts: string[]): number | null {
  if (parts.length === 2) {
    const mins = Number.parseInt(parts[0], 10);
    const secs = Number.parseInt(parts[1], 10);
    if (!Number.isFinite(mins) || !Number.isFinite(secs) || mins < 0 || mins > 999 || secs < 0 || secs > 59) {
      return null;
    }
    return mins * 60 + secs;
  }
  if (parts.length === 3) {
    const hours = Number.parseInt(parts[0], 10);
    const mins = Number.parseInt(parts[1], 10);
    const secs = Number.parseInt(parts[2], 10);
    if (
      !Number.isFinite(hours) ||
      !Number.isFinite(mins) ||
      !Number.isFinite(secs) ||
      hours < 0 ||
      hours > 999 ||
      mins < 0 ||
      mins > 59 ||
      secs < 0 ||
      secs > 59
    ) {
      return null;
    }
    return hours * 3600 + mins * 60 + secs;
  }
  return null;
}

/** Parse an exact `m:ss`, `mm:ss` or `h:mm:ss` token into seconds. */
export function parseTimecode(token: string): number | null {
  const t = token.trim();
  if (!new RegExp(`^${TIMECODE_SOURCE}$`).test(t)) return null;
  return parseParts(t.split(":"));
}

/** Format seconds as `m:ss` (or `h:mm:ss` for an hour or more). */
export function formatTimecode(seconds: number): string {
  const total = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${m}:${String(s).padStart(2, "0")}`;
}

/**
 * Split comment text into plain text and clickable timecode segments.
 * Timestamps beyond the known recording duration are left as plain text.
 */
export function extractTimecodeSegments(
  text: string,
  options: TimecodeExtractOptions = {},
): TimecodeSegment[] {
  if (!text) return [];
  const duration =
    typeof options.durationSec === "number" && Number.isFinite(options.durationSec) && options.durationSec > 0
      ? options.durationSec
      : null;
  const tolerance = options.durationToleranceSec ?? 1;
  const out: TimecodeSegment[] = [];
  const pushText = (value: string) => {
    if (!value) return;
    const last = out[out.length - 1];
    if (last && last.type === "text") last.text += value;
    else out.push({ type: "text", text: value });
  };

  const re = new RegExp(TIMECODE_SOURCE, "g");
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const start = match.index;
    const raw = match[0];
    const end = start + raw.length;
    const prev = start > 0 ? text[start - 1] : undefined;
    const next = end < text.length ? text[end] : undefined;
    if (isWordOrColon(prev) || isWordOrColon(next)) continue;
    const seconds = parseTimecode(raw);
    if (seconds == null) continue;
    if (duration != null && seconds > duration + tolerance) continue;
    pushText(text.slice(cursor, start));
    out.push({ type: "timecode", text: raw, seconds });
    cursor = end;
  }
  pushText(text.slice(cursor));
  return out;
}

export interface CommentMomentNode {
  id: number;
  author: string;
  content: string;
  likes?: number;
  deleted?: boolean;
  created_at?: string;
  replies?: CommentMomentNode[];
}

export interface CommentMoment {
  seconds: number;
  label: string;
  author: string;
  excerpt: string;
  likes: number;
  commentId: number;
}

export interface CommentMomentsOptions {
  durationSec?: number | null;
  limit?: number;
  mergeSeconds?: number;
}

/**
 * Build a compact "moment reel" from timestamped comments. Mentions within
 * `mergeSeconds` are clustered, clusters are ranked by comment likes, and the
 * strongest few are returned in chronological order.
 */
export function extractTimestampedMoments(
  comments: CommentMomentNode[],
  options: CommentMomentsOptions = {},
): CommentMoment[] {
  const limit = Math.max(1, options.limit ?? 6);
  const mergeSeconds = Math.max(0, options.mergeSeconds ?? 5);

  interface Mention {
    seconds: number;
    weight: number;
    likes: number;
    commentId: number;
    author: string;
    content: string;
  }

  const mentions: Mention[] = [];
  const walk = (list: CommentMomentNode[], depth: number) => {
    if (depth > 5) return;
    for (const comment of list) {
      if (!comment || comment.deleted) continue;
      const likes = Math.max(0, Number(comment.likes) || 0);
      const segments = extractTimecodeSegments(comment.content || "", { durationSec: options.durationSec });
      for (const segment of segments) {
        if (segment.type !== "timecode" || segment.seconds <= 0) continue;
        mentions.push({
          seconds: segment.seconds,
          weight: likes + 1,
          likes,
          commentId: comment.id,
          author: comment.author || "Anonymous",
          content: comment.content || "",
        });
      }
      if (comment.replies?.length) walk(comment.replies, depth + 1);
    }
  };
  walk(comments, 0);
  if (mentions.length === 0) return [];

  mentions.sort((a, b) => a.seconds - b.seconds || b.weight - a.weight);

  interface Cluster {
    anchorSeconds: number;
    weight: number;
    likes: number;
    rep: Mention;
  }
  const clusters: Cluster[] = [];
  for (const mention of mentions) {
    const current = clusters[clusters.length - 1];
    if (current && mention.seconds - current.anchorSeconds <= mergeSeconds) {
      current.weight += mention.weight;
      if (mention.weight > current.rep.weight) current.rep = mention;
      if (mention.likes > current.likes) current.likes = mention.likes;
      continue;
    }
    clusters.push({ anchorSeconds: mention.seconds, weight: mention.weight, likes: mention.likes, rep: mention });
  }

  clusters.sort((a, b) => b.weight - a.weight || a.rep.seconds - b.rep.seconds);
  const selected = clusters.slice(0, limit);
  selected.sort((a, b) => a.rep.seconds - b.rep.seconds);

  return selected.map((cluster) => {
    const rep = cluster.rep;
    const excerpt = rep.content.replace(/\s+/g, " ").trim();
    return {
      seconds: rep.seconds,
      label: formatTimecode(rep.seconds),
      author: rep.author,
      excerpt: excerpt.length > 90 ? `${excerpt.slice(0, 87).trimEnd()}…` : excerpt,
      likes: cluster.likes,
      commentId: rep.commentId,
    };
  });
}
