import { notifyUser } from "./notify.js";

/** Shared status → message wording so the admin PATCH routes can't drift apart. */
export const REQUEST_STATUS_LABELS: Record<string, string> = {
  approved: "approved ✓",
  rejected: "rejected ✗",
  done: "completed ✓",
  pending: "pending",
};

export interface NotifiableRequest {
  id: number;
  user_id: string;
  platform: string;
  performer_username: string | null;
  status: string;
}

/**
 * Notify the requester that their request changed status.
 *
 * Both the admin route and the user-visible status route call this. The
 * user-visible route previously duplicated the update without notifying, so a
 * status change made through it was silent — the requester never learned.
 */
export async function notifyRequestStatusChange(request: NotifiableRequest): Promise<void> {
  const performerName = request.performer_username ?? "a performer";
  const newLabel = REQUEST_STATUS_LABELS[request.status] ?? request.status;
  const message = `Your request for @${performerName} on ${request.platform} has been ${newLabel}.`;

  await notifyUser({
    userId: request.user_id,
    type: "request_status",
    message,
    relatedId: String(request.id),
  });
}
