import { useQuery, useMutation, useQueryClient, keepPreviousData } from "@tanstack/react-query";
import { QUERY_PRESETS } from "./query-client";
import { getSupabase } from "./supabase";

export interface Recording {
  id: string;
  channel_id?: string | null;
  username: string;
  filename: string;
  timestamp: string;
  room_title?: string | null;
  tags?: string[];
  viewers?: number | null;
  resolution?: string | null;
  framerate?: number | null;
  filesize?: number | null;
  duration?: number | null;
  gender?: string | null;
  thumbnail_url?: string | null;
  embed_url?: string | null;
  preview_url?: string | null;
  sprite_url?: string | null;
  instance_id?: string | null;
  created_at: string;
  updated_at?: string | null;
  links?: Record<string, string> | null;
  thumbnail_mirrors?: Record<string, string> | null;
  sprite_mirrors?: Record<string, string> | null;
  preview_mirrors?: Record<string, string> | null;
  site?: "chaturbate" | "stripchat" | string | null;
}

export interface Performer {
  username: string;
  recording_count: number;
  latest_thumbnail?: string | null;
  sprite_url?: string | null;
  gender?: string | null;
  latest_timestamp?: string | null;
  first_seen?: string | null;
  fallback_images?: string[] | null;
}

export interface PerformersResponse {
  performers: Performer[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export interface PerformerProfile {
  username: string;
  recording_count?: number;
  gender?: string | null;
  recordings: Recording[];
}

export interface TagCount {
  tag: string;
  count: number;
}

export interface SiteStats {
  total_recordings: number;
  total_performers: number;
  total_tags: number;
  total_size_bytes: number;
  newest_recording?: string | null;
}

export type ListRecordingsSort = "newest" | "oldest" | "largest" | "popular" | "relevant";

export interface ListRecordingsParams {
  page?: number;
  limit?: number;
  search?: string;
  tags?: string;
  gender?: string;
  resolution?: string;
  sort?: ListRecordingsSort;
}

export interface ListRecordingsResponse {
  data: Recording[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  totalIsEstimate?: boolean;
}

import { resolveApiPath } from "./api-base";

const API_TIMEOUT_MS = 15_000;
const inflightGetRequests = new Map<string, Promise<unknown>>();

async function fetchApi<T>(path: string, options?: RequestInit): Promise<T> {
  const method = (options?.method ?? "GET").toUpperCase();
  const url = resolveApiPath(path);

  // Only deduplicate plain GET requests with no custom headers or signal.
  // When headers are present (e.g. Authorization), two concurrent requests
  // to the same URL may need different responses (auth vs anon), so they
  // must NOT share a promise.
  if (method === "GET" && !options?.signal && !options?.headers) {
    const cacheKey = url.toString();
    const existing = inflightGetRequests.get(cacheKey);
    if (existing) return existing as Promise<T>;

    const promise = fetchApiUncached<T>(url, method, options).finally(() => {
      if (inflightGetRequests.get(cacheKey) === promise) {
        inflightGetRequests.delete(cacheKey);
      }
    });
    inflightGetRequests.set(cacheKey, promise);
    return promise;
  }

  return fetchApiUncached<T>(url, method, options);
}

async function fetchApiUncached<T>(
  url: RequestInfo | URL,
  method: string,
  options?: RequestInit,
): Promise<T> {
  const controller = new AbortController();
  const externalSignal = options?.signal;
  const forwardAbort = () => controller.abort(externalSignal?.reason);
  if (externalSignal?.aborted) {
    forwardAbort();
  } else {
    externalSignal?.addEventListener("abort", forwardAbort, { once: true });
  }
  // Always enforce our own timeout, even when React Query supplies a signal.
  const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS);

  try {
    const headers = new Headers(options?.headers);
    if (!headers.has("accept")) headers.set("accept", "application/json");
    if (method !== "GET" && method !== "HEAD" && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }

    const res = await fetch(url, {
      ...options,
      method,
      headers,
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(await res.text());
    return res.json();
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener("abort", forwardAbort);
  }
}

export type RecommendationMode = "blend" | "trending" | "fresh";

export function useListRecommendations(
  params: { page?: number; limit?: number; exclude?: string; mode?: RecommendationMode; id?: string } = {},
  queryOptions?: { enabled?: boolean; placeholderData?: unknown; staleTime?: number },
) {
  const searchParams = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== "") searchParams.set(key, value.toString());
  });
  // Normalise the exclude list so two sessions with the same recently-watched
  // set share one edge-cache entry (the URL is the cache key).
  if (params.exclude) {
    const ids = [...new Set(params.exclude.split(",").map((id) => id.trim()).filter(Boolean))]
      .sort()
      .slice(0, 40);
    if (ids.length) searchParams.set("exclude", ids.join(","));
    else searchParams.delete("exclude");
  }

  return useQuery({
    queryKey: ["recommendations", searchParams.toString()],
    queryFn: async () => {
      const headers: Record<string, string> = {};
      const sb = await getSupabase();
      const { data: { session } } = await sb.auth.getSession();
      if (session?.access_token) headers["Authorization"] = `Bearer ${session.access_token}`;
      return fetchApi<ListRecordingsResponse>(`/api/recordings/recommendations?${searchParams}`, {
        headers,
      });
    },
    enabled: queryOptions?.enabled ?? true,
    placeholderData: queryOptions?.placeholderData as ListRecordingsResponse | undefined,
    ...QUERY_PRESETS.page(),
    ...(queryOptions?.staleTime !== undefined ? { staleTime: queryOptions.staleTime } : {}),
  });
}

export function useListPerformers(
  params?: {
    page?: number;
    limit?: number;
    search?: string;
    gender?: string;
    sort?: "count" | "name" | "recent" | "new";
  },
  queryOptions?: Partial<{ staleTime: number; enabled: boolean }>,
) {
  const searchParams = new URLSearchParams();
  if (params?.page) searchParams.set("page", params.page.toString());
  if (params?.limit) searchParams.set("limit", params.limit.toString());
  if (params?.search) searchParams.set("search", params.search);
  if (params?.gender) searchParams.set("gender", params.gender);
  if (params?.sort) searchParams.set("sort", params.sort);

  return useQuery({
    queryKey: ["performers", searchParams.toString()],
    queryFn: ({ signal }) =>
      fetchApi<PerformersResponse>(`/api/performers?${searchParams}`, { signal }),
    enabled: queryOptions?.enabled ?? true,
    placeholderData: keepPreviousData,
    ...QUERY_PRESETS.page(3 * 60_000),
    staleTime: queryOptions?.staleTime,
  });
}

export function useGetPerformer(username: string) {
  return useQuery({
    queryKey: ["performer", username],
    queryFn: () => fetchApi<PerformerProfile>(`/api/performers/${username}`),
    enabled: !!username,
    ...QUERY_PRESETS.page(),
  });
}

export function useListRecordings(
  params: ListRecordingsParams = {},
  queryOptions?: { enabled?: boolean; placeholderData?: unknown; staleTime?: number },
) {
  const searchParams = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== "") searchParams.set(key, value.toString());
  });

  return useQuery({
    queryKey: ["recordings", searchParams.toString()],
    queryFn: () => fetchApi<ListRecordingsResponse>(`/api/recordings?${searchParams}`),
    enabled: queryOptions?.enabled ?? true,
    placeholderData: queryOptions?.placeholderData as ListRecordingsResponse | undefined,
    ...QUERY_PRESETS.page(),
    ...(queryOptions?.staleTime !== undefined ? { staleTime: queryOptions.staleTime } : {}),
  });
}

export function useListTags(queryOptions?: { enabled?: boolean; staleTime?: number }) {
  return useQuery({
    queryKey: ["tags"],
    queryFn: ({ signal }) => fetchApi<TagCount[]>(`/api/tags`, { signal }),
    enabled: queryOptions?.enabled ?? true,
    ...QUERY_PRESETS.page(),
    ...(queryOptions?.staleTime !== undefined ? { staleTime: queryOptions.staleTime } : {}),
  });
}

export function useGetStats() {
  return useQuery({
    queryKey: ["stats"],
    queryFn: () => fetchApi<SiteStats>(`/api/stats`),
    ...QUERY_PRESETS.stats(),
  });
}

// ─── Search Suggestions ──────────────────────────────────────────

export interface SearchSuggestion {
  type: "performer" | "recording" | "tag";
  label: string;
  subtitle?: string;
  image_url?: string | null;
  href: string;
}

export interface SearchSuggestionsResponse {
  suggestions: SearchSuggestion[];
  query: string;
}

/**
 * Fetch search suggestions as the user types.
 * Debounce is handled by the caller (typically ~250ms).
 */
export function useSearchSuggestions(
  query: string,
  queryOptions?: { enabled?: boolean },
) {
  // Server matching is case-insensitive and trims whitespace, so normalize
  // both the query key and URL to share cache entries for equivalent input.
  const normalizedQuery = query.trim().toLowerCase();

  return useQuery({
    queryKey: ["search", "suggestions", normalizedQuery],
    queryFn: ({ signal }) =>
      fetchApi<SearchSuggestionsResponse>(
        `/api/search?q=${encodeURIComponent(normalizedQuery)}`,
        { signal },
      ),
    enabled: (queryOptions?.enabled ?? true) && normalizedQuery.length >= 2,
    ...QUERY_PRESETS.search(),
    gcTime: 5 * 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });
}

export interface PerformerLookupResult {
  exists: boolean;
  platform: string;
  username: string;
  display_name?: string;
  avatar_url?: string;
  is_online?: boolean;
  last_seen?: string;
  room_title?: string;
  viewer_count?: number;
  follower_count?: number;
  profile_url: string;
  in_archive: boolean;
  archive_thumbnail?: string | null;
  archive_recording_count?: number;
  archive_last_recording?: string | null;
  platform_check_failed?: boolean;
}

export function usePerformerLookup(platform: string, username: string) {
  return useQuery({
    queryKey: ["performer-lookup", platform, username],
    queryFn: async () => {
      const params = new URLSearchParams({ platform, username });
      const data = await fetchApi<PerformerLookupResult>(`/api/performers/lookup?${params}`);
      // Fail open. A response without a boolean `exists` means some other
      // handler answered this URL (the edge worker used to serve the generic
      // /performers/:username profile payload here, which has no `exists` and
      // made every Chaturbate username render "Performer not found"). Treat it
      // as "could not verify" so the wizard offers manual review instead of
      // refusing a performer who really exists.
      if (typeof data?.exists !== "boolean") {
        return { ...data, exists: false, platform_check_failed: true } as PerformerLookupResult;
      }
      return data;
    },
    enabled: !!platform && username.length >= 2,
    // Short staleTime so re-checking a performer re-fetches from server.
    // The server-side cache (Redis) still protects against repeated fetches to Stripchat.
    staleTime: 30_000,
    gcTime: 60_000,
    retry: 1,
    retryDelay: 1000,
  });
}

export interface UserRequest {
  id: number;
  user_id: string;
  platform: string;
  performer_username: string | null;
  stream_link: string | null;
  notes: string | null;
  priority: string;
  status: string;
  created_at: string;
}

export function useMyRequests(queryOptions?: { enabled?: boolean }) {
  return useQuery({
    queryKey: ["my-requests"],
    queryFn: async () => {
      const sb = await getSupabase();
      const { data: { session } } = await sb.auth.getSession();
      const headers: Record<string, string> = {};
      if (session?.access_token) headers["Authorization"] = `Bearer ${session.access_token}`;
      return fetchApi<UserRequest[]>("/api/requests", { headers });
    },
    enabled: queryOptions?.enabled ?? true,
    staleTime: 10_000,
  });
}

export function useDeleteRequest() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: number) => {
      const sb = await getSupabase();
      const { data: { session } } = await sb.auth.getSession();
      const token = session?.access_token;
      return fetchApi<{ ok: boolean }>(`/api/requests/${id}`, {
        method: "DELETE",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["my-requests"] });
      queryClient.invalidateQueries({ queryKey: ["requests"] });
    },
  });
}

export function useCreateRequest() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (data: {
      platform: string;
      performer_username?: string;
      stream_link?: string;
      notes?: string;
      priority?: string;
    }) => {
      const sb = await getSupabase();
      const { data: { session } } = await sb.auth.getSession();
      const token = session?.access_token;
      return fetchApi<{ id: string; already_tracked?: boolean; message?: string }>("/api/requests", {
        method: "POST",
        body: JSON.stringify(data),
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
    },
    onSuccess: () => {
      // The user's own list lives under ["my-requests"]; invalidating only
      // ["requests"] left My Requests / Profile showing stale data until a
      // manual reload. Cover both keys (the admin panel refetches its own).
      queryClient.invalidateQueries({ queryKey: ["my-requests"] });
      queryClient.invalidateQueries({ queryKey: ["requests"] });
    },
  });
}

export function getGetPerformerQueryKey(username: string) {
  return ["performer", username];
}

export function useGetRecording(id: string) {
  return useQuery({
    queryKey: ["recording", id],
    queryFn: () => fetchApi<Recording>(`/api/recordings/${id}`),
    enabled: !!id,
    ...QUERY_PRESETS.detail(),
  });
}

export function useListRelatedRecordings(id: string, limit = 8) {
  return useQuery({
    queryKey: ["recordings", "related", id, limit],
    queryFn: () => fetchApi<Recording[]>(`/api/recordings/related?id=${id}&limit=${limit}`),
    enabled: !!id,
    ...QUERY_PRESETS.page(),
  });
}

export function useGetReactions(
  params: { recording_id: string; session_id?: string },
  queryOptions?: { query?: { enabled?: boolean; queryKey?: unknown[] } },
) {
  const { recording_id, session_id } = params;
  const qs = session_id ? `?session_id=${encodeURIComponent(session_id)}` : "";
  return useQuery<{
    likes: number;
    dislikes: number;
    user_reaction?: string | null;
  }>({
    queryKey: queryOptions?.query?.queryKey ?? ["reactions", recording_id, session_id],
    queryFn: () =>
      fetchApi(`/api/recordings/${recording_id}/reactions${qs}`),
    enabled: queryOptions?.query?.enabled ?? !!recording_id,
    ...QUERY_PRESETS.search(), // reactions change fast
  });
}

export function useToggleReaction() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (vars: {
      data: {
        recording_id: string;
        type: "like" | "dislike";
        session_id: string;
      };
    }) =>
      fetchApi<{
        likes: number;
        dislikes: number;
        user_reaction: string;
      }>(`/api/recordings/${vars.data.recording_id}/reactions`, {
        method: "POST",
        body: JSON.stringify({
          type: vars.data.type,
          session_id: vars.data.session_id,
        }),
      }),
    onSuccess: (_, vars) => {
      const rid = vars.data.recording_id;
      const sid = vars.data.session_id;
      queryClient.invalidateQueries({ queryKey: ["reactions", rid, sid] });
      queryClient.invalidateQueries({ queryKey: ["recording", rid] });
    },
  });
}

export function getGetRecordingQueryKey(id: string) {
  return ["recording", id];
}

export function getListRelatedRecordingsQueryKey(id: string, limit = 8) {
  return ["recordings", "related", id, limit];
}

export function getGetReactionsQueryKey(
  params: string | { recording_id: string; session_id?: string },
) {
  if (typeof params === "string") return ["reactions", params];
  return ["reactions", params.recording_id, params.session_id];
}

export interface Comment {
  id: number;
  recording_id: string;
  user_id?: string;
  parent_id?: number | null;
  author: string;
  content: string;
  deleted?: boolean;
  likes: number;
  user_liked?: boolean;
  created_at: string;
  replies?: Comment[];
}

export type ListCommentsSort = "new" | "old" | "top";

export interface ListCommentsParams {
  recording_id: string;
  page?: number;
  limit?: number;
  sort?: ListCommentsSort;
  session_id?: string;
}

export function useListComments(params: ListCommentsParams) {
  const searchParams = new URLSearchParams();
  searchParams.set("recording_id", params.recording_id);
  if (params.page) searchParams.set("page", params.page.toString());
  if (params.limit) searchParams.set("limit", params.limit.toString());
  if (params.sort) searchParams.set("sort", params.sort);
  if (params.session_id) searchParams.set("session_id", params.session_id);

  return useQuery<{ data: Comment[]; total: number; page: number; limit: number; totalPages: number }>({
    queryKey: ["comments", searchParams.toString()],
    queryFn: () => fetchApi<{ data: Comment[]; total: number; page: number; limit: number; totalPages: number }>(`/api/comments?${searchParams}`),
    ...QUERY_PRESETS.page(),
  });
}

export function useCreateComment() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (vars: {
      data: {
        recording_id: string;
        author?: string;
        content: string;
        session_id: string;
      };
    }) =>
      fetchApi<Comment>("/api/comments", {
        method: "POST",
        body: JSON.stringify(vars.data),
      }),
    onSuccess: (_, vars) => {
      queryClient.invalidateQueries({
        queryKey: ["comments", `recording_id=${vars.data.recording_id}`],
      });
    },
  });
}

export function useCreateReply() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (vars: {
      commentId: string | number;
      data: {
        author?: string;
        content: string;
        session_id: string;
      };
    }) =>
      fetchApi<Comment>(`/api/comments/${vars.commentId}/replies`, {
        method: "POST",
        body: JSON.stringify(vars.data),
      }),
    onSuccess: () => {
      // Parent component decides which query to invalidate
      // (the reply endpoint doesn't expose recording_id directly)
    },
  });
}

export function useToggleCommentLike() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (vars: {
      commentId: string | number;
      data: {
        session_id: string;
      };
    }) =>
      fetchApi<{ likes: number; liked: boolean }>(
        `/api/comments/${vars.commentId}/like`,
        {
          method: "POST",
          body: JSON.stringify({
            session_id: vars.data.session_id,
          }),
        },
      ),
    onSuccess: () => {
      // Parent component decides which query to invalidate
      // (we don't have recording_id here)
    },
  });
}

export function getListCommentsQueryKey(params: ListCommentsParams) {
  const searchParams = new URLSearchParams();
  searchParams.set("recording_id", params.recording_id);
  if (params.page) searchParams.set("page", params.page.toString());
  if (params.limit) searchParams.set("limit", params.limit.toString());
  if (params.sort) searchParams.set("sort", params.sort);
  if (params.session_id) searchParams.set("session_id", params.session_id);
  return ["comments", searchParams.toString()];
}

// ─── View Counting ───────────────────────────────────────────

const VIEWED_SET_KEY = "vault_viewed_recordings";

/**
 * Track a view for a recording. Uses sessionStorage to ensure we only
 * count one view per video per browser session.
 *
 * Returns true if the view was tracked, false if already viewed this session.
 */
export async function trackView(recordingId: string): Promise<boolean> {
  // Check sessionStorage dedup
  try {
    const viewed = JSON.parse(sessionStorage.getItem(VIEWED_SET_KEY) || "[]") as string[];
    if (viewed.includes(recordingId)) {
      return false; // Already counted this session
    }

    // Send view event to API
    await fetchApi<{ viewers: number }>(`/api/recordings/${recordingId}/view`, {
      method: "POST",
    });

    // Mark as viewed
    viewed.push(recordingId);
    sessionStorage.setItem(VIEWED_SET_KEY, JSON.stringify(viewed));
    return true;
  } catch {
    // Silently fail — view tracking is non-critical
    return false;
  }
}
