import { getSupabase } from "./supabase";
import { resolveApiPath } from "./api-base";
import type { SavedRecording } from "./bookmarks";
import type { Recording } from "@workspace/api-client-react";

async function authHeaders(): Promise<Record<string, string>> {
  const sb = await getSupabase();
  const {
    data: { session },
  } = await sb.auth.getSession();
  if (!session?.access_token) return {};
  return { Authorization: `Bearer ${session.access_token}` };
}

async function apiFetch<T>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const headers = {
    ...(options.body ? { "Content-Type": "application/json" } : {}),
    ...(await authHeaders()),
    ...(options.headers as Record<string, string> | undefined),
  };
  const res = await fetch(resolveApiPath(path), { ...options, headers });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  if (res.status === 204) return undefined as T;
  return res.json();
}

export interface CloudItem {
  recording_id: string;
  metadata: string | null;
  saved_at?: string;
  watched_at?: string;
  added_at?: string;
  /** Playlist order (migration 013). Null/absent = legacy/unranked row. */
  position?: number | null;
  progress?: number;
  last_position_ms?: number;
  total_watch_ms?: number;
}

export interface PublicPlaylistAuthor {
  display_name?: string | null;
  avatar_url?: string | null;
  username?: string | null;
}

export interface PublicPlaylistCardItem {
  recording_id: string;
  metadata?: string | null;
}

export interface PublicPlaylist {
  id: string;
  user_id: string;
  name: string;
  description?: string | null;
  item_count: number;
  created_at: string;
  updated_at: string;
  items?: PublicPlaylistCardItem[];
  author?: PublicPlaylistAuthor | null;
}

export interface CloudCollection {
  id: string;
  name: string;
  description: string | null;
  created_at: string;
  updated_at: string;
  item_count?: number;
  first_item_metadata?: string | null;
}

export interface PerformerFollow {
  performer_username: string;
  followed_at: string;
}

export interface UserNotification {
  id: number;
  type: string;
  message: string;
  related_id: string | null;
  is_read: boolean;
  created_at: string;
}

export interface UserProfile {
  user_id: string;
  display_name: string | null;
  avatar_url: string | null;
  bio: string | null;
  created_at: string;
  updated_at: string;
}

export interface ContinueWatchingItem {
  recording_id: string;
  metadata: string | null;
  watched_at: string;
  progress: number;
  last_position_ms: number;
  total_watch_ms: number;
}

export interface PerformerWatchStat {
  username: string;
  count: number;
  watchMs: number;
}

export interface WatchStats {
  totalWatchMs: number;
  totalVideos: number;
  completedVideos: number;
  avgProgress: number;
  topPerformers: PerformerWatchStat[];
  dayBuckets: number[];
  hourBuckets: number[];
}

export function parseCloudItem(item: CloudItem): SavedRecording {
  if (item.metadata) {
    try {
      const parsed = JSON.parse(item.metadata) as SavedRecording;
      return { ...parsed, id: item.recording_id };
    } catch {}
  }
  return {
    id: item.recording_id,
    username: "",
    filename: item.recording_id,
    room_title: undefined,
    thumbnail_url: undefined,
    resolution: undefined,
    timestamp: "",
    saved_at:
      item.saved_at ?? item.watched_at ?? item.added_at ?? new Date().toISOString(),
  };
}

export function recordingToMeta(rec: SavedRecording): string {
  return JSON.stringify(rec);
}

/**
 * Convert a parsed cloud item (from saved/history/watch-later) into the
 * Recording shape expected by VideoCard. Used in History, Bookmarks, and
 * WatchLater pages — extracted here to avoid duplication.
 */
export function cloudItemToRecording(r: ReturnType<typeof parseCloudItem>) {
  return {
    id: r.id,
    username: r.username,
    filename: r.filename,
    room_title: r.room_title ?? null,
    thumbnail_url: r.thumbnail_url ?? null,
    preview_url: r.preview_url ?? null,
    sprite_url: r.sprite_url ?? null,
    resolution: r.resolution ?? null,
    duration: r.duration ?? null,
    timestamp: r.timestamp,
    created_at: r.saved_at,
    tags: [] as string[],
    viewers: null,
    framerate: null,
    filesize: null,
    gender: null,
    embed_url: null,
    instance_id: null,
    channel_id: null,
    updated_at: null,
  };
}

export const userApi = {
  getPublicPlaylists: () => apiFetch<PublicPlaylist[]>("/api/playlists"),
  getPublicPlaylist: (id: string) => apiFetch<PublicPlaylist>(`/api/playlists/${id}`),
  getPublicPlaylistItems: (id: string) => apiFetch<CloudItem[]>(`/api/playlists/${id}/items`),


  getProfile: () => apiFetch<UserProfile>("/api/user/profile"),
  updateProfile: (data: Partial<UserProfile>) =>
    apiFetch<UserProfile>("/api/user/profile", {
      method: "PUT",
      body: JSON.stringify(data),
    }),

  getRole: () => apiFetch<{ role: string }>("/api/user/role"),

  getSaved: () => apiFetch<CloudItem[]>("/api/user/saved"),
  addSaved: (recording_id: string, metadata: string) =>
    apiFetch("/api/user/saved", {
      method: "POST",
      body: JSON.stringify({ recording_id, metadata }),
    }),
  removeSaved: (recording_id: string) =>
    apiFetch(`/api/user/saved/${encodeURIComponent(recording_id)}`, {
      method: "DELETE",
    }),
  clearSaved: () => apiFetch("/api/user/saved", { method: "DELETE" }),

  getHistory: () => apiFetch<CloudItem[]>("/api/user/history"),
  addHistory: (recording_id: string, metadata: string) =>
    apiFetch("/api/user/history", {
      method: "POST",
      body: JSON.stringify({ recording_id, metadata }),
    }),
  updateHistoryProgress: (
    recording_id: string,
    progress: number,
    last_position_ms: number,
    total_watch_ms: number,
  ) =>
    apiFetch("/api/user/history", {
      method: "POST",
      body: JSON.stringify({ recording_id, progress, last_position_ms, total_watch_ms }),
    }),
  getContinueWatching: (limit = 12) =>
    apiFetch<ContinueWatchingItem[]>(`/api/user/history/continue?limit=${limit}`),
  getWatchStats: () => apiFetch<WatchStats>("/api/user/history/stats"),
  clearHistory: () =>
    apiFetch("/api/user/history", { method: "DELETE" }),

  getWatchLater: () => apiFetch<CloudItem[]>("/api/user/watch-later"),
  addWatchLater: (recording_id: string, metadata: string) =>
    apiFetch("/api/user/watch-later", {
      method: "POST",
      body: JSON.stringify({ recording_id, metadata }),
    }),
  removeWatchLater: (recording_id: string) =>
    apiFetch(`/api/user/watch-later/${encodeURIComponent(recording_id)}`, {
      method: "DELETE",
    }),
  clearWatchLater: () =>
    apiFetch("/api/user/watch-later", { method: "DELETE" }),

  getCollections: () => apiFetch<CloudCollection[]>("/api/user/collections"),
  createCollection: (name: string, description?: string) =>
    apiFetch<CloudCollection>("/api/user/collections", {
      method: "POST",
      body: JSON.stringify({ name, description }),
    }),
  updateCollection: (id: string, name: string, description?: string | null) =>
    apiFetch<CloudCollection>(`/api/user/collections/${id}`, {
      method: "PUT",
      body: JSON.stringify({ name, description }),
    }),
  deleteCollection: (id: string) =>
    apiFetch(`/api/user/collections/${id}`, { method: "DELETE" }),
  getCollectionItems: (id: string) =>
    apiFetch<CloudItem[]>(`/api/user/collections/${id}/items`),
  addCollectionItem: (id: string, recording_id: string, metadata: string) =>
    apiFetch(`/api/user/collections/${id}/items`, {
      method: "POST",
      body: JSON.stringify({ recording_id, metadata }),
    }),
  removeCollectionItem: (id: string, recording_id: string) =>
    apiFetch(
      `/api/user/collections/${id}/items/${encodeURIComponent(recording_id)}`,
      { method: "DELETE" },
    ),
  /**
   * Persist a collection's full ordering (drag & drop). The server renumbers
   * atomically by array index — send every id, in the desired order.
   */
  reorderCollectionItems: (id: string, recording_ids: string[]) =>
    apiFetch<{ ok: boolean; updated: number }>(
      `/api/user/collections/${id}/items/reorder`,
      { method: "PUT", body: JSON.stringify({ recording_ids }) },
    ),

  getFollows: () => apiFetch<PerformerFollow[]>("/api/user/follows"),
  /**
   * New recordings from performers the user explicitly follows.
   * Drives the "New from your performers" rail; empty when they follow nobody.
   */
  getNewForYou: (limit = 12, days = 14) =>
    apiFetch<Recording[]>(`/api/user/new-for-you?limit=${limit}&days=${days}`),
  addFollow: (performer_username: string) =>
    apiFetch("/api/user/follows", {
      method: "POST",
      body: JSON.stringify({ performer_username }),
    }),
  removeFollow: (username: string) =>
    apiFetch(`/api/user/follows/${encodeURIComponent(username)}`, {
      method: "DELETE",
    }),

  getNotificationStats: () =>
    apiFetch<{ total: number; unread: number }>("/api/user/notifications/stats"),
  getNotifications: (opts?: { limit?: number; offset?: number }) => {
    const params = new URLSearchParams();
    if (opts?.limit) params.set("limit", String(opts.limit));
    if (opts?.offset) params.set("offset", String(opts.offset));
    const qs = params.toString();
    return apiFetch<UserNotification[]>(`/api/user/notifications${qs ? `?${qs}` : ""}`);
  },
  markAllRead: () =>
    apiFetch("/api/user/notifications/read-all", { method: "PUT" }),
  markAsRead: (id: number) =>
    apiFetch(`/api/user/notifications/${id}/read`, { method: "PUT" }),
  markAsReadBatch: (ids: number[]) =>
    apiFetch("/api/user/notifications/read-batch", {
      method: "PUT",
      body: JSON.stringify({ ids }),
    }),
  deleteNotification: (id: number) =>
    apiFetch(`/api/user/notifications/${id}`, { method: "DELETE" }),
  clearNotifications: () =>
    apiFetch("/api/user/notifications", { method: "DELETE" }),

  getNotificationPreferences: () =>
    apiFetch<{ type: string; enabled: boolean; email_enabled: boolean }[]>("/api/user/notification-preferences"),
  updateNotificationPreferences: (preferences: { type: string; enabled: boolean; email_enabled?: boolean }[]) =>
    apiFetch("/api/user/notification-preferences", {
      method: "PUT",
      body: JSON.stringify({ preferences }),
    }),

  getSoundPreferences: () =>
    apiFetch<{ sound_enabled: boolean; vibration_enabled: boolean }>("/api/user/sound-preferences"),
  updateSoundPreferences: (data: { sound_enabled?: boolean; vibration_enabled?: boolean }) =>
    apiFetch("/api/user/sound-preferences", {
      method: "PUT",
      body: JSON.stringify(data),
    }),
};
