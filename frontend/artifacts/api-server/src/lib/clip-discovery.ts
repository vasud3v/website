/**
 * Pure validation/helpers for public clip discovery (Phases 6 + 7).
 */

import { createHash } from "node:crypto";

export const PUBLIC_CLIP_SORTS = ["new", "popular", "trending", "liked"] as const;
export type PublicClipSort = (typeof PUBLIC_CLIP_SORTS)[number];

export const PUBLIC_CLIP_KINDS = [
  "auto_highlight",
  "auto_moment",
  "user_clip",
  "showreel",
] as const;
export type PublicClipKind = (typeof PUBLIC_CLIP_KINDS)[number];

export const PUBLIC_CLIP_COLS =
  "id,performer_key,performer_username,recording_id,kind,source,start_sec,duration_sec,score,reason,status,clip_url,clip_mirrors,thumb_url,size_bytes,view_count,like_count,created_at,updated_at";

export const PUBLIC_CLIP_DEFAULT_LIMIT = 24;
export const PUBLIC_CLIP_MAX_LIMIT = 48;
export const PUBLIC_CLIP_MAX_OFFSET = 10_000;
export const TRENDING_WINDOW_DAYS = 7;

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string };

const PERFORMER_FILTER_RE = /^[a-zA-Z0-9_.-]{1,64}$/;

function queryString(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value) && typeof value[0] === "string") return value[0].trim();
  return "";
}

export interface PublicClipFilters {
  kind: PublicClipKind | null;
  sort: PublicClipSort;
  performer: string | null;
  limit: number;
  offset: number;
}

export function parsePublicClipFilters(
  query: Record<string, unknown>,
): ValidationResult<PublicClipFilters> {
  const rawKind = queryString(query.kind).toLowerCase();
  let kind: PublicClipKind | null = null;
  if (rawKind && rawKind !== "all") {
    if (!(PUBLIC_CLIP_KINDS as readonly string[]).includes(rawKind)) {
      return { ok: false, error: "Invalid kind filter" };
    }
    kind = rawKind as PublicClipKind;
  }

  const rawSort = queryString(query.sort).toLowerCase();
  let sort: PublicClipSort = "new";
  if (rawSort) {
    if (!(PUBLIC_CLIP_SORTS as readonly string[]).includes(rawSort)) {
      return { ok: false, error: "sort must be one of: new, popular, trending, liked" };
    }
    sort = rawSort as PublicClipSort;
  }

  const rawPerformer = queryString(query.performer).toLowerCase();
  let performer: string | null = null;
  if (rawPerformer) {
    if (!PERFORMER_FILTER_RE.test(rawPerformer)) {
      return { ok: false, error: "Invalid performer filter" };
    }
    performer = rawPerformer;
  }

  const limitRaw = Number.parseInt(queryString(query.limit), 10);
  const limit = Number.isFinite(limitRaw)
    ? Math.min(Math.max(limitRaw, 1), PUBLIC_CLIP_MAX_LIMIT)
    : PUBLIC_CLIP_DEFAULT_LIMIT;
  const offsetRaw = Number.parseInt(queryString(query.offset), 10);
  const offset = Number.isFinite(offsetRaw)
    ? Math.min(Math.max(offsetRaw, 0), PUBLIC_CLIP_MAX_OFFSET)
    : 0;

  return { ok: true, value: { kind, sort, performer, limit, offset } };
}

/** True when the DB schema for Phase 6 has not been applied yet. */
export function isMissingClipViewSchemaError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { code?: string; message?: string; details?: string };
  if (e.code === "42703" || e.code === "PGRST202" || e.code === "PGRST204") return true;
  const text = `${e.message ?? ""} ${e.details ?? ""}`;
  return (
    /column .*(view_count|like_count).* does not exist/i.test(text) ||
    /could not find the function .*increment_clip_view/i.test(text) ||
    /function .*increment_clip_view.* does not exist/i.test(text)
  );
}

/** True when the Phase 8 likes schema/table has not been applied yet. */
export function isMissingLikeSchemaError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { code?: string; message?: string; details?: string };
  if (
    e.code === "42703" ||
    e.code === "42P01" ||
    e.code === "PGRST202" ||
    e.code === "PGRST205"
  ) {
    return true;
  }
  const text = `${e.message ?? ""} ${e.details ?? ""}`;
  return /clip_likes|like_count/i.test(text);
}

/**
 * True when the Phase 7 trending RPC itself is not deployed yet. The API then
 * gracefully degrades `sort=trending` to the Phase 6 `popular` ordering.
 */
export function isMissingTrendingRpcError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { code?: string; message?: string; details?: string };
  const text = `${e.message ?? ""} ${e.details ?? ""}`;
  if (/get_trending_clips/i.test(text)) return true;
  if (e.code === "42883" || e.code === "42P01") return true;
  if (e.code === "PGRST202" && !/view_count/i.test(text)) return true;
  return false;
}

/**
 * True when the Phase 7 view-dedup RPC/table is not deployed yet. The API then
 * falls back to the Phase 6 `increment_clip_view` counter-only behavior.
 */
export function isMissingViewDedupSchemaError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { code?: string; message?: string; details?: string };
  const text = `${e.message ?? ""} ${e.details ?? ""}`;
  if (/record_clip_view/i.test(text) || /clip_views/i.test(text)) return true;
  if (e.code === "42883" || e.code === "42P01") return true;
  if (e.code === "PGRST202" && !/view_count/i.test(text)) return true;
  return false;
}

/** Phase 2 — clip watch-time feedback vocabulary shared with the ML trainer. */
export const CLIP_FEEDBACK_EVENT_TYPES = ["watch", "impression", "complete", "share"] as const;
export type ClipFeedbackEventType = (typeof CLIP_FEEDBACK_EVENT_TYPES)[number];

export interface ClipFeedbackPayload {
  event_type: ClipFeedbackEventType;
  watched_ms: number;
  duration_ms: number;
  completion_pct: number;
  placement: string;
}

const MAX_FEEDBACK_MS = 6 * 60 * 60 * 1000;
const PLACEMENT_RE = /^[a-z0-9_-]{1,32}$/;

/**
 * Validate and clamp a clip watch-feedback payload. Completion is derived from
 * watched/duration when the client omits it, then clamped to [0,1] because the
 * DB CHECK constraint allows up to 1.001.
 */
export function parseClipFeedbackPayload(body: unknown): ValidationResult<ClipFeedbackPayload> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "Invalid feedback payload" };
  }
  const b = body as Record<string, unknown>;
  const rawEvent = typeof b.event_type === "string" ? b.event_type.trim().toLowerCase() : "watch";
  const eventType = rawEvent || "watch";
  if (!(CLIP_FEEDBACK_EVENT_TYPES as readonly string[]).includes(eventType)) {
    return { ok: false, error: "Invalid feedback event_type" };
  }

  const watched = Number(b.watched_ms);
  if (!Number.isFinite(watched) || watched < 0 || watched > MAX_FEEDBACK_MS) {
    return { ok: false, error: "watched_ms must be 0..21600000" };
  }
  const duration = b.duration_ms == null ? 0 : Number(b.duration_ms);
  if (!Number.isFinite(duration) || duration < 0 || duration > MAX_FEEDBACK_MS) {
    return { ok: false, error: "duration_ms must be 0..21600000" };
  }
  if ((eventType === "watch" || eventType === "complete") && watched <= 0) {
    return { ok: false, error: "watched_ms must be greater than zero" };
  }
  if (watched <= 0 && duration <= 0) {
    return { ok: false, error: "watched_ms or duration_ms is required" };
  }

  let pct =
    b.completion_pct == null
      ? duration > 0
        ? watched / duration
        : 0
      : Number(b.completion_pct);
  if (!Number.isFinite(pct)) pct = duration > 0 ? watched / duration : 0;
  pct = Math.min(1, Math.max(0, pct));

  const rawPlacement = typeof b.placement === "string" ? b.placement.trim().toLowerCase() : "unknown";
  const placement = PLACEMENT_RE.test(rawPlacement) ? rawPlacement : "unknown";

  return {
    ok: true,
    value: {
      event_type: eventType as ClipFeedbackEventType,
      watched_ms: Math.round(watched),
      duration_ms: Math.round(duration),
      completion_pct: Math.round(pct * 1000) / 1000,
      placement,
    },
  };
}

/** True when migration 044's clip_feedback table is not applied yet. */
export function isMissingFeedbackSchemaError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { code?: string; message?: string; details?: string };
  if (
    e.code === "42P01" ||
    e.code === "42703" ||
    e.code === "PGRST204" ||
    e.code === "PGRST205"
  ) {
    return true;
  }
  const text = `${e.message ?? ""} ${e.details ?? ""}`;
  return /clip_feedback/i.test(text);
}

/** UTC calendar day key (YYYY-MM-DD) used for daily unique view dedup. */
export function utcDateKey(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/**
 * Stable, privacy-preserving daily viewer fingerprint. The day is embedded in
 * both the hash and the DB row, so a viewer can increment a clip at most once
 * per UTC day while raw IP/UA data never leaves the API process.
 */
export function buildClipViewerKey(
  ip: string,
  userAgent: string,
  day: string,
  salt: string,
): string {
  return createHash("sha256")
    .update(`${salt}|${day}|${ip.trim().toLowerCase()}|${userAgent.slice(0, 256)}`)
    .digest("hex");
}
