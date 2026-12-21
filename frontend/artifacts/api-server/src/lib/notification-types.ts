/**
 * Canonical notification event types.
 *
 * This is the single source of truth for the server. The Cloudflare worker
 * (`frontend/artifacts/video-archive/public/_worker.js`) and the SPA
 * (`src/lib/notification-types.ts`) carry their own copies because they ship in
 * separate bundles; `__tests__/notification-types-contract.test.ts` fails the
 * build when the three lists drift apart.
 */
export const NOTIFICATION_TYPES = [
  "request_submitted",
  "request_status",
  "recording_available",
] as const;

export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

export function isNotificationType(value: unknown): value is NotificationType {
  return typeof value === "string" && (NOTIFICATION_TYPES as readonly string[]).includes(value);
}
