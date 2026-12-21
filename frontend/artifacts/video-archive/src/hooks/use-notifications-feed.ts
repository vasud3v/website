import { useCallback, useMemo } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { userApi, type UserNotification } from "@/lib/user-api";

/**
 * One shared notifications cache for the whole app.
 *
 * The bell, the notification centre and the "mark this request's notifications
 * read" behaviour used to keep two different query keys
 * (["user","notifications"] and ["user","notifications","infinite"]), so
 * opening /notifications fetched the same first page twice and the bell could
 * show a stale list while the page showed fresh data.
 *
 * Every consumer now shares `["user","notifications","infinite"]`, so React
 * Query de-duplicates the first page. Realtime invalidations and mutations key
 * off the `["user","notifications"]` prefix and therefore refresh all of them.
 */

export const NOTIF_PAGE_SIZE = 50;
export const NOTIFICATIONS_QUERY_KEY = ["user", "notifications", "infinite"] as const;
export const NOTIFICATIONS_STATS_KEY = ["user", "notifications", "stats"] as const;

export function useNotificationsFeed(opts?: {
  enabled?: boolean;
  refetchInterval?: number;
}) {
  const enabled = opts?.enabled ?? true;

  const query = useInfiniteQuery({
    queryKey: NOTIFICATIONS_QUERY_KEY,
    queryFn: async ({ pageParam = 0 }) => {
      const res = await userApi.getNotifications({ limit: NOTIF_PAGE_SIZE, offset: pageParam });
      return Array.isArray(res) ? res : [];
    },
    initialPageParam: 0,
    getNextPageParam: (lastPage, allPages) => {
      if (!Array.isArray(lastPage) || lastPage.length < NOTIF_PAGE_SIZE) return undefined;
      return allPages.length * NOTIF_PAGE_SIZE;
    },
    enabled,
    staleTime: 10_000,
    refetchInterval: opts?.refetchInterval,
    refetchOnWindowFocus: true,
    retry: 1,
  });

  const notifications = useMemo(() => {
    if (!query.data?.pages) return [] as UserNotification[];
    return query.data.pages
      .filter(Array.isArray)
      .flat()
      .filter(Boolean) as UserNotification[];
  }, [query.data]);

  return { ...query, notifications };
}

export function useNotificationStats(opts?: {
  enabled?: boolean;
  refetchInterval?: number;
}) {
  return useQuery({
    queryKey: NOTIFICATIONS_STATS_KEY,
    queryFn: () => userApi.getNotificationStats(),
    enabled: opts?.enabled ?? true,
    staleTime: 10_000,
    refetchInterval: opts?.refetchInterval,
    retry: 1,
  });
}

/** Invalidate every notification-derived query (list, pages, stats). */
export function useInvalidateNotifications() {
  const queryClient = useQueryClient();
  return useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ["user", "notifications"] });
  }, [queryClient]);
}
