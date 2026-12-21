import { useCallback, useEffect, useRef } from "react";
import { useMutation } from "@tanstack/react-query";
import { userApi, type UserNotification } from "@/lib/user-api";
import {
  useInvalidateNotifications,
  useNotificationsFeed,
} from "@/hooks/use-notifications-feed";

/**
 * Shared access to the current user's notifications, plus the "mark the
 * notifications that point at this request as read" behaviour.
 *
 * Both the My Requests list and the request-detail page reached from a
 * notification link need this. It reads from the same cache as the bell
 * (`useNotificationsFeed`) so those screens never disagree, and a status change
 * seen in one place is reflected in the other.
 */
export function useRequestNotifications(enabled: boolean) {
  const { notifications } = useNotificationsFeed({ enabled });
  const invalidate = useInvalidateNotifications();

  const markRead = useMutation({
    mutationFn: (ids: number[]) => userApi.markAsReadBatch(ids),
    onSuccess: invalidate,
  });

  const unreadIdsForRequest = useCallback(
    (requestId: number | string) =>
      (notifications as UserNotification[])
        .filter((n) => !n.is_read && n.related_id === String(requestId))
        .map((n) => n.id),
    [notifications],
  );

  return { notifications, markRead, unreadIdsForRequest };
}

/**
 * Mark every notification pointing at `requestId` read once per mount/session
 * view. Used by the request-detail page, which is where notification links land.
 */
export function useMarkRequestNotificationsRead(
  requestId: string | null,
  enabled: boolean,
) {
  const { markRead, unreadIdsForRequest } = useRequestNotifications(enabled);
  const handled = useRef<string | null>(null);

  useEffect(() => {
    if (!requestId || !enabled) return;
    if (handled.current === requestId) return;
    const ids = unreadIdsForRequest(requestId);
    if (ids.length === 0) return;
    handled.current = requestId;
    markRead.mutate(ids);
  }, [requestId, enabled, unreadIdsForRequest, markRead]);
}
