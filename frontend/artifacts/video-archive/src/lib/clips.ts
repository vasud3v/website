import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { resolveApiPath } from "./api-base";
import { resolveSupabaseConfig } from "./supabase";

export interface ClipRecording {
  id: string;
  username?: string | null;
  room_title?: string | null;
  thumbnail_url?: string | null;
  duration?: number | null;
  timestamp?: string | null;
}

/** One ready row from public.clips, as consumed by performer pages. */
export interface PerformerClip {
  id: string;
  performer_key: string;
  performer_username: string;
  recording_id?: string | null;
  kind: string;
  source?: string | null;
  start_sec: number;
  duration_sec: number;
  score?: number | null;
  reason?: string | null;
  status: string;
  clip_url?: string | null;
  clip_mirrors?: Record<string, string> | null;
  thumb_url?: string | null;
  size_bytes?: number | null;
  view_count: number;
  like_count: number;
  /** Present on API discovery responses (authenticated or not). */
  liked_by_me?: boolean;
  /** Unique views in the trending window (only present on trending results). */
  recent_views?: number | null;
  created_at?: string | null;
  updated_at?: string | null;
  recording?: ClipRecording | null;
}

export interface PublicClipsResponse {
  clips: PerformerClip[];
  total: number;
  limit: number;
  offset: number;
}

export type PublicClipSort = "new" | "popular" | "trending" | "liked";

export const PUBLIC_CLIP_SELECT =
  "id,performer_key,performer_username,recording_id,kind,source,start_sec,duration_sec,score,reason,status,clip_url,clip_mirrors,thumb_url,size_bytes,view_count,like_count,created_at,updated_at";

const CLIP_HOST_ORDER = ["MewPocket", "Catbox", "AnonDrop", "FileDitch", "Buzzheavier"] as const;

/** Minimal clip playback shape shared by gallery and My Clips entries. */
export type PlayableClip = {
  clip_url?: string | null;
  clip_mirrors?: Record<string, string> | null;
};

/** Ordered direct-playback mirror chain for a clip (primary first). */
export function buildClipMirrors(clip: PlayableClip | null | undefined): string[] {
  if (!clip) return [];
  const out: string[] = [];
  const add = (u: string | null | undefined) => {
    const t = u?.trim();
    if (t && !out.includes(t)) out.push(t);
  };
  add(clip.clip_url);
  if (clip.clip_mirrors) {
    for (const host of CLIP_HOST_ORDER) add(clip.clip_mirrors[host]);
    for (const value of Object.values(clip.clip_mirrors)) add(value);
  }
  return out;
}

/** Short human label for the badge shown on a clip card. */
export function clipKindLabel(clip: PerformerClip): string {
  if (clip.kind === "auto_highlight") return "Spotlight";
  if (clip.kind === "user_clip") return "Fan clip";
  if (clip.kind === "showreel") return "Showreel";
  switch ((clip.reason || "").toLowerCase()) {
    case "tip_spike":
      return "Tip spike";
    case "chat_burst":
      return "Chat burst";
    case "hype_burst":
      return "Hype burst";
    case "viewer_spike":
      return "Viewer spike";
    case "audio":
      return "Audio peak";
    default:
      return "Active moment";
  }
}

/** Compact public view-count label (e.g. 942, 1.2k, 3.4m). */
export function formatClipViews(count: number | null | undefined): string {
  const n = Number.isFinite(Number(count)) ? Math.max(0, Math.floor(Number(count))) : 0;
  if (n < 1_000) return String(n);
  if (n < 1_000_000) {
    const value = n / 1_000;
    const formatted = value >= 100 ? String(Math.round(value)) : value.toFixed(1).replace(/\.0$/, "");
    return `${formatted}k`;
  }
  const value = n / 1_000_000;
  const formatted = value >= 100 ? String(Math.round(value)) : value.toFixed(1).replace(/\.0$/, "");
  return `${formatted}m`;
}

function positiveNumber(value: unknown, fallback = 0): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function normalizeRecording(raw: unknown): ClipRecording | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.id !== "string") return null;
  return {
    id: rec.id,
    username: typeof rec.username === "string" ? rec.username : null,
    room_title: typeof rec.room_title === "string" ? rec.room_title : null,
    thumbnail_url: typeof rec.thumbnail_url === "string" ? rec.thumbnail_url : null,
    duration: rec.duration == null ? null : Number(rec.duration) || null,
    timestamp: typeof rec.timestamp === "string" ? rec.timestamp : null,
  };
}

export function normalizeClipRow(raw: Record<string, unknown>): PerformerClip | null {
  if (!raw || typeof raw.id !== "string" || typeof raw.clip_url !== "string") return null;
  const url = raw.clip_url.trim();
  if (!url) return null;
  return {
    id: raw.id,
    performer_key: typeof raw.performer_key === "string" ? raw.performer_key : "",
    performer_username: typeof raw.performer_username === "string" ? raw.performer_username : "",
    recording_id: typeof raw.recording_id === "string" ? raw.recording_id : null,
    kind: typeof raw.kind === "string" ? raw.kind : "auto_moment",
    source: typeof raw.source === "string" ? raw.source : null,
    start_sec: Math.max(0, Number(raw.start_sec) || 0),
    duration_sec: positiveNumber(raw.duration_sec, 15),
    score: Number(raw.score) || 0,
    reason: typeof raw.reason === "string" ? raw.reason : null,
    status: typeof raw.status === "string" ? raw.status : "ready",
    clip_url: url,
    clip_mirrors:
      raw.clip_mirrors && typeof raw.clip_mirrors === "object"
        ? (raw.clip_mirrors as Record<string, string>)
        : null,
    thumb_url: typeof raw.thumb_url === "string" ? raw.thumb_url : null,
    size_bytes: Number(raw.size_bytes) || 0,
    view_count: Math.max(0, Math.floor(Number(raw.view_count) || 0)),
    like_count: Math.max(0, Math.floor(Number(raw.like_count) || 0)),
    liked_by_me: typeof raw.liked_by_me === "boolean" ? raw.liked_by_me : undefined,
    recent_views:
      raw.recent_views == null
        ? null
        : Math.max(0, Math.floor(Number(raw.recent_views) || 0)),
    created_at: typeof raw.created_at === "string" ? raw.created_at : null,
    updated_at: typeof raw.updated_at === "string" ? raw.updated_at : null,
    recording: normalizeRecording(raw.recording),
  };
}

/**
 * Fetch ready clips for a performer from the public PostgREST endpoint.
 * Returns [] on any error so the performer page degrades gracefully.
 */
export async function fetchPerformerClips(
  username: string,
  options: { limit?: number; signal?: AbortSignal } = {},
): Promise<PerformerClip[]> {
  const key = username.trim().toLowerCase();
  if (!key) return [];
  const { url, key: anonKey } = resolveSupabaseConfig();
  const limit = Math.max(1, Math.min(options.limit ?? 24, 60));
  const params = new URLSearchParams({
    performer_key: `eq.${key}`,
    status: "eq.ready",
    deleted_at: "is.null",
    clip_url: "not.is.null",
    select: PUBLIC_CLIP_SELECT,
    order: "created_at.desc",
    limit: String(limit),
  });
  const res = await fetch(`${url.replace(/\/$/, "")}/rest/v1/clips?${params.toString()}`, {
    headers: { apikey: anonKey, Authorization: `Bearer ${anonKey}` },
    signal: options.signal,
  });
  if (!res.ok) return [];
  const rows = (await res.json()) as unknown;
  if (!Array.isArray(rows)) return [];
  return rows
    .map((row) => (row && typeof row === "object" ? normalizeClipRow(row as Record<string, unknown>) : null))
    .filter((clip): clip is PerformerClip => clip !== null);
}

async function readApiError(res: Response): Promise<string> {
  let message = `HTTP ${res.status}`;
  try {
    const body = (await res.json()) as { error?: unknown };
    if (typeof body?.error === "string" && body.error.trim()) message = body.error.trim();
  } catch {
    // Non-JSON error body — keep the HTTP status.
  }
  return message;
}

function normalizeClipRows(rows: unknown): PerformerClip[] {
  if (!Array.isArray(rows)) return [];
  return rows
    .map((row) => (row && typeof row === "object" ? normalizeClipRow(row as Record<string, unknown>) : null))
    .filter((clip): clip is PerformerClip => clip !== null);
}

export interface FetchPublicClipsParams {
  kind?: string | null;
  sort?: PublicClipSort;
  performer?: string | null;
  limit?: number;
  offset?: number;
  /** Optional user token so the API can annotate `liked_by_me`. */
  accessToken?: string | null;
}

function publicClipHeaders(accessToken?: string | null): Record<string, string> {
  const headers: Record<string, string> = { Accept: "application/json" };
  const token = accessToken?.trim();
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

/** Fetch the global public clip feed through the API (enriched + paginated). */
export async function fetchPublicClips(
  params: FetchPublicClipsParams = {},
  signal?: AbortSignal,
): Promise<PublicClipsResponse> {
  const search = new URLSearchParams();
  if (params.kind && params.kind !== "all") search.set("kind", params.kind);
  if (params.sort) search.set("sort", params.sort);
  if (params.performer) search.set("performer", params.performer);
  if (params.limit != null) search.set("limit", String(params.limit));
  if (params.offset != null) search.set("offset", String(params.offset));
  const qs = search.toString();
  const res = await fetch(resolveApiPath(`/api/clips${qs ? `?${qs}` : ""}`), {
    headers: publicClipHeaders(params.accessToken),
    signal,
  });
  if (!res.ok) throw new Error(await readApiError(res));
  const body = (await res.json()) as Record<string, unknown>;
  const clips = normalizeClipRows(body.clips);
  return {
    clips,
    total: typeof body.total === "number" && Number.isFinite(body.total) ? body.total : clips.length,
    limit: typeof body.limit === "number" ? body.limit : params.limit ?? clips.length,
    offset: typeof body.offset === "number" ? body.offset : params.offset ?? 0,
  };
}

/** Fetch one ready clip by id for shareable `/clips?clip=<id>` links. */
export async function fetchPublicClip(
  id: string,
  options: { signal?: AbortSignal; accessToken?: string | null } = {},
): Promise<PerformerClip | null> {
  const clipId = id.trim();
  if (!clipId) return null;
  const res = await fetch(resolveApiPath(`/api/clips/${encodeURIComponent(clipId)}`), {
    headers: publicClipHeaders(options.accessToken),
    signal: options.signal,
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(await readApiError(res));
  const body = (await res.json()) as { clip?: unknown };
  if (!body?.clip || typeof body.clip !== "object") return null;
  return normalizeClipRow(body.clip as Record<string, unknown>);
}

/** Performer profile multi-clip gallery query. */
export function usePerformerClips(username: string | undefined) {
  const key = (username || "").trim().toLowerCase();
  return useQuery<PerformerClip[]>({
    queryKey: ["performer", "clips", key],
    enabled: !!key,
    staleTime: 5 * 60_000,
    queryFn: ({ signal }) => fetchPerformerClips(key, { signal }),
  });
}

/** Infinite global clip feed used by /clips. */
export function usePublicClips(params: {
  kind?: string;
  sort?: PublicClipSort;
  performer?: string;
  limit?: number;
  enabled?: boolean;
  accessToken?: string | null;
  viewerId?: string | null;
}) {
  const kind = params.kind && params.kind !== "all" ? params.kind : "all";
  const sort = params.sort ?? "new";
  const performer = (params.performer ?? "").trim().toLowerCase();
  const limit = params.limit ?? 24;
  const viewerId = params.viewerId ?? "guest";
  return useInfiniteQuery({
    queryKey: ["clips", "public", kind, sort, performer, limit, viewerId],
    enabled: params.enabled ?? true,
    initialPageParam: 0,
    staleTime: 60_000,
    retry: 1,
    queryFn: async ({ pageParam = 0, signal }) =>
      fetchPublicClips(
        {
          kind: kind === "all" ? null : kind,
          sort,
          performer: performer || null,
          limit,
          offset: pageParam,
          accessToken: params.accessToken,
        },
        signal,
      ),
    getNextPageParam: (lastPage) => {
      const next = lastPage.offset + lastPage.clips.length;
      return lastPage.clips.length > 0 && next < lastPage.total ? next : undefined;
    },
  });
}

/** Single clip query for shared/deep-linked clip URLs. */
export function usePublicClip(
  id: string | null | undefined,
  options: { accessToken?: string | null; viewerId?: string | null } = {},
) {
  const clipId = (id ?? "").trim();
  const viewerId = options.viewerId ?? "guest";
  return useQuery<PerformerClip | null>({
    queryKey: ["clips", "public", "one", clipId, viewerId],
    enabled: !!clipId,
    staleTime: 60_000,
    retry: 1,
    queryFn: ({ signal }) =>
      fetchPublicClip(clipId, { signal, accessToken: options.accessToken }),
  });
}

const viewedClipIds = new Set<string>();

/**
 * Record a play once per browser session/tab. Fire-and-forget friendly: the
 * caller can ignore the resolved count (null on duplicate or failure).
 */
export async function trackClipView(clipId: string): Promise<number | null> {
  const id = clipId.trim();
  if (!id || typeof window === "undefined") return null;
  const storageKey = `vault:clip-viewed:${id}`;
  try {
    if (viewedClipIds.has(id) || window.sessionStorage.getItem(storageKey)) return null;
  } catch {
    if (viewedClipIds.has(id)) return null;
  }
  viewedClipIds.add(id);
  try {
    const res = await fetch(resolveApiPath(`/api/clips/${encodeURIComponent(id)}/view`), {
      method: "POST",
      headers: { Accept: "application/json" },
    });
    if (!res.ok) {
      viewedClipIds.delete(id);
      return null;
    }
    const body = (await res.json()) as { view_count?: unknown };
    const count = Number(body?.view_count);
    if (!Number.isFinite(count)) return null;
    try {
      window.sessionStorage.setItem(storageKey, "1");
    } catch {
      // Session storage can be blocked; the in-memory set still dedupes.
    }
    return count;
  } catch {
    viewedClipIds.delete(id);
    return null;
  }
}

export interface ClipFeedbackInput {
  watched_ms: number;
  duration_ms: number;
  completion_pct?: number;
  placement?: string;
  event_type?: "watch" | "impression" | "complete" | "share";
}

/**
 * Send anonymized watch-time feedback for the moment ranker. Fire-and-forget
 * with `keepalive` so the request survives modal unmount/navigation. Failures
 * are swallowed: the feedback table is supplementary and may not be deployed.
 */
export function trackClipFeedback(clipId: string, input: ClipFeedbackInput): void {
  const id = clipId.trim();
  if (!id || typeof window === "undefined") return;
  const watched = Math.max(0, Math.round(Number(input.watched_ms) || 0));
  const duration = Math.max(0, Math.round(Number(input.duration_ms) || 0));
  if (watched <= 0 && duration <= 0) return;
  const pct =
    input.completion_pct != null && Number.isFinite(Number(input.completion_pct))
      ? Math.min(1, Math.max(0, Number(input.completion_pct)))
      : duration > 0
        ? Math.min(1, watched / duration)
        : 0;
  const body = JSON.stringify({
    event_type: input.event_type ?? (pct >= 0.9 ? "complete" : "watch"),
    watched_ms: watched,
    duration_ms: duration,
    completion_pct: Math.round(pct * 1000) / 1000,
    placement: input.placement ?? "unknown",
  });
  try {
    const url = resolveApiPath(`/api/clips/${encodeURIComponent(id)}/feedback`);
    if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
      const blob = new Blob([body], { type: "application/json" });
      if (navigator.sendBeacon(url, blob)) return;
    }
    void fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body,
      keepalive: true,
    }).catch(() => {});
  } catch {
    // Feedback is best-effort.
  }
}
