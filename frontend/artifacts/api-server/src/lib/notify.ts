import { supabase } from "./supabase.js";
import { logger } from "./logger.js";
import { notificationEnabled } from "./notification-prefs.js";
import { NOTIFICATION_TYPES, type NotificationType } from "./notification-types.js";

export { NOTIFICATION_TYPES };
export type { NotificationType };

/**
 * Create an in-app notification for a user, respecting their per-type
 * preference (defaults to enabled when no preference row exists).
 *
 * Delivery failures are non-critical: this helper never throws, so a
 * notification glitch can't fail the request that triggered it. Preference
 * lookups that fail are logged instead of being silently treated as "enabled",
 * which is what previously hid a schema mismatch where the preferences table
 * had no `notification_type` column at all.
 */
export async function notifyUser(params: {
  userId: string;
  type: NotificationType;
  message: string;
  relatedId?: string;
}): Promise<void> {
  const { userId, type, message, relatedId } = params;

  try {
    if (!(await notificationEnabled(userId, type))) return;

    const { error } = await supabase.from("user_notifications").insert({
      user_id: userId,
      type,
      message: message.slice(0, 2000),
      related_id: relatedId === undefined ? null : String(relatedId),
      is_read: false,
    });

    if (error) {
      logger.warn({ err: error, userId, type }, "[notify] insert failed");
    }
  } catch (err) {
    // Non-critical — swallow so the caller flow succeeds regardless.
    logger.warn({ err, userId, type }, `[notify] failed to deliver ${type} notification`);
  }
}
