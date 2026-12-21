import { supabase } from "./supabase.js";
import { logger } from "./logger.js";
import {
  NOTIFICATION_TYPES,
  isNotificationType,
  type NotificationType,
} from "./notification-types.js";

/**
 * Notification + sound preference storage.
 *
 * The canonical store is `user_notification_preferences` (one row per
 * user/type), introduced by migration 030. Deployed databases that predate that
 * migration have a different table shape (per-user boolean columns), so every
 * read layers defaults -> auth user metadata -> table rows and never throws on
 * a missing column. Writes go to the table first and are mirrored into auth
 * metadata, which keeps the Cloudflare edge working before the migration lands.
 */

export interface NotificationPref {
  enabled: boolean;
  email_enabled: boolean;
}

export type NotificationPrefs = Record<NotificationType, NotificationPref>;

export interface SoundPrefs {
  sound_enabled: boolean;
  vibration_enabled: boolean;
}

export type PrefSource = "table" | "metadata";

function supabaseBaseUrl(): string {
  const raw = (process.env.SUPABASE_URL || "https://supabase.chuglii.in").trim();
  return (raw.startsWith("http") ? raw : `https://${raw}`).replace(/\/+$/, "");
}

function serviceRoleKey(): string | null {
  return process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() || null;
}

export function defaultNotificationPrefs(): NotificationPrefs {
  const prefs = {} as NotificationPrefs;
  for (const type of NOTIFICATION_TYPES) {
    prefs[type] = { enabled: true, email_enabled: false };
  }
  return prefs;
}

export function mergeNotificationPrefs(
  prefs: NotificationPrefs,
  raw: unknown,
): NotificationPrefs {
  if (!raw || typeof raw !== "object") return prefs;

  for (const type of NOTIFICATION_TYPES) {
    const value = (raw as Record<string, unknown>)[type];
    if (!value || typeof value !== "object") continue;
    const entry = value as { enabled?: unknown; email_enabled?: unknown };
    prefs[type] = {
      enabled: entry.enabled !== false,
      email_enabled: entry.email_enabled === true,
    };
  }
  return prefs;
}

/** Read a user's auth metadata through the Admin API (service role only). */
async function readAuthMetadata(userId: string): Promise<Record<string, unknown> | null> {
  const key = serviceRoleKey();
  if (!key) return null;

  try {
    const res = await fetch(
      `${supabaseBaseUrl()}/auth/v1/admin/users/${encodeURIComponent(userId)}`,
      { headers: { apikey: key, Authorization: `Bearer ${key}` } },
    );
    if (!res.ok) return null;
    const body = (await res.json()) as { user_metadata?: Record<string, unknown> };
    return body?.user_metadata ?? null;
  } catch {
    return null;
  }
}

/** Merge a patch into a user's auth metadata. */
async function writeAuthMetadata(
  userId: string,
  patch: Record<string, unknown>,
): Promise<boolean> {
  const key = serviceRoleKey();
  if (!key) return false;

  const current = await readAuthMetadata(userId);
  try {
    const res = await fetch(
      `${supabaseBaseUrl()}/auth/v1/admin/users/${encodeURIComponent(userId)}`,
      {
        method: "PUT",
        headers: {
          apikey: key,
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ user_metadata: { ...(current || {}), ...patch } }),
      },
    );
    return res.ok;
  } catch {
    return false;
  }
}

export async function readNotificationPrefs(
  userId: string,
  legacyMetadata?: unknown,
): Promise<{ prefs: NotificationPrefs; source: PrefSource }> {
  const prefs = defaultNotificationPrefs();
  const metadata =
    legacyMetadata !== undefined ? legacyMetadata : await readAuthMetadata(userId);
  mergeNotificationPrefs(prefs, metadata);

  try {
    const { data, error } = await supabase
      .from("user_notification_preferences")
      .select("notification_type,enabled,email_enabled")
      .eq("user_id", userId);

    if (!error && Array.isArray(data)) {
      const raw: Record<string, NotificationPref> = {};
      for (const row of data as {
        notification_type: string;
        enabled: boolean | null;
        email_enabled: boolean | null;
      }[]) {
        if (!isNotificationType(row.notification_type)) continue;
        raw[row.notification_type] = {
          enabled: row.enabled,
          email_enabled: row.email_enabled,
        } as NotificationPref;
      }
      mergeNotificationPrefs(prefs, raw);
      return { prefs, source: "table" };
    }

    if (error) {
      // 42703 / PGRST204 => the live table predates migration 030.
      logger.warn(
        { code: (error as { code?: string }).code, userId },
        "notification preferences table unavailable; using auth metadata",
      );
    }
  } catch (err) {
    logger.warn({ err, userId }, "notification preferences read failed; using auth metadata");
  }

  return { prefs, source: "metadata" };
}

export async function saveNotificationPrefs(
  userId: string,
  updates: Partial<Record<NotificationType, Partial<NotificationPref>>>,
): Promise<{ prefs: NotificationPrefs; wroteTable: boolean; wroteMetadata: boolean }> {
  const { prefs: current } = await readNotificationPrefs(userId);
  const merged = mergeNotificationPrefs({ ...current }, updates);

  const rows = NOTIFICATION_TYPES.map((type) => ({
    user_id: userId,
    notification_type: type,
    enabled: merged[type].enabled,
    email_enabled: merged[type].email_enabled,
    updated_at: new Date().toISOString(),
  }));

  let wroteTable = false;
  try {
    const { error } = await supabase
      .from("user_notification_preferences")
      .upsert(rows, { onConflict: "user_id, notification_type" });
    wroteTable = !error;
    if (error) {
      logger.warn(
        { code: (error as { code?: string }).code, userId },
        "notification preferences table write failed; mirroring to auth metadata",
      );
    }
  } catch (err) {
    logger.warn({ err, userId }, "notification preferences table write threw");
  }

  const wroteMetadata = await writeAuthMetadata(userId, { notification_preferences: merged });

  return { prefs: merged, wroteTable, wroteMetadata };
}

/** True when the user wants an in-app notification of `type`. Defaults to on. */
export async function notificationEnabled(
  userId: string,
  type: NotificationType,
  legacyMetadata?: unknown,
): Promise<boolean> {
  const { prefs } = await readNotificationPrefs(userId, legacyMetadata);
  return prefs[type]?.enabled !== false;
}

// ─── Sound / vibration (user_profiles, migration 030) ───────────────────────

export async function readSoundPrefs(
  userId: string,
  legacyMetadata?: unknown,
): Promise<SoundPrefs> {
  const meta = (legacyMetadata || {}) as Record<string, unknown>;
  const prefs: SoundPrefs = {
    sound_enabled: meta.sound_enabled !== false,
    vibration_enabled: meta.vibration_enabled !== false,
  };

  try {
    const { data, error } = await supabase
      .from("user_profiles")
      .select("sound_enabled,vibration_enabled")
      .eq("user_id", userId)
      .maybeSingle();

    if (!error && data) {
      const row = data as { sound_enabled?: boolean | null; vibration_enabled?: boolean | null };
      prefs.sound_enabled = row.sound_enabled !== false;
      prefs.vibration_enabled = row.vibration_enabled !== false;
    } else if (error) {
      logger.warn(
        { code: (error as { code?: string }).code, userId },
        "sound preferences columns unavailable; using auth metadata",
      );
    }
  } catch (err) {
    logger.warn({ err, userId }, "sound preferences read failed; using auth metadata");
  }

  return prefs;
}

export async function saveSoundPrefs(
  userId: string,
  patch: Partial<SoundPrefs>,
): Promise<boolean> {
  let wroteTable = false;
  try {
    const { error } = await supabase
      .from("user_profiles")
      .upsert(
        { user_id: userId, ...patch, updated_at: new Date().toISOString() },
        { onConflict: "user_id" },
      );
    wroteTable = !error;
    if (error) {
      logger.warn(
        { code: (error as { code?: string }).code, userId },
        "sound preferences table write failed; mirroring to auth metadata",
      );
    }
  } catch (err) {
    logger.warn({ err, userId }, "sound preferences table write threw");
  }

  const wroteMetadata = await writeAuthMetadata(userId, patch as Record<string, unknown>);
  return wroteTable || wroteMetadata;
}
