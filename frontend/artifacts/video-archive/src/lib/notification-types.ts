/**
 * Canonical notification event types for the SPA.
 *
 * The API server (`artifacts/api-server/src/lib/notification-types.ts`) and the
 * Cloudflare worker (`public/_worker.js`) keep their own copies because they are
 * emitted into separate bundles; `notification-types-contract.test.ts` fails the
 * build when any of the three lists drift, so new event types cannot silently
 * degrade to a generic "Archive update" label.
 */
export const NOTIFICATION_TYPES = [
  "request_submitted",
  "request_status",
  "recording_available",
] as const;

export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

export interface NotificationTypeCopy {
  label: string;
  shortLabel: string;
  description: string;
}

export const NOTIFICATION_TYPE_COPY: Record<NotificationType, NotificationTypeCopy> = {
  request_submitted: {
    label: "Request submitted",
    shortLabel: "Request",
    description: "Your recording request was received.",
  },
  request_status: {
    label: "Request update",
    shortLabel: "Request",
    description: "The status of one of your requests changed.",
  },
  recording_available: {
    label: "Recording available",
    shortLabel: "Recording",
    description: "A new recording matches one of your requests.",
  },
};

export function isNotificationType(value: unknown): value is NotificationType {
  return typeof value === "string" && (NOTIFICATION_TYPES as readonly string[]).includes(value);
}
