/**
 * Pure validation helpers for Phase 5 clip reporting and admin moderation.
 */

export const CLIP_REPORT_REASONS = [
  "privacy",
  "consent",
  "minors",
  "copyright",
  "impersonation",
  "harassment",
  "spam",
  "other",
] as const;

export type ClipReportReason = (typeof CLIP_REPORT_REASONS)[number];

export const CLIP_REPORT_STATUSES = [
  "pending",
  "reviewing",
  "resolved",
  "dismissed",
] as const;

export type ClipReportStatus = (typeof CLIP_REPORT_STATUSES)[number];

export const CLIP_REPORT_STATUS_UPDATES = ["reviewing", "resolved", "dismissed"] as const;

export const CLIP_MODERATION_ACTIONS = ["hide", "restore"] as const;

export type ClipModerationAction = (typeof CLIP_MODERATION_ACTIONS)[number];

export const CLIP_KINDS = ["auto_highlight", "auto_moment", "user_clip", "showreel"] as const;
export const CLIP_STATUSES = ["queued", "processing", "ready", "failed"] as const;

export const CLIP_REPORT_MAX_DETAILS = 2000;
export const CLIP_REPORT_MAX_ADMIN_NOTES = 3000;
export const CLIP_REPORT_MAX_MODERATION_NOTE = 1000;
export const CLIP_REPORT_OTHER_MIN_DETAILS = 10;

export const CLIP_REPORT_COLS =
  "id,clip_id,reporter_id,reason,details,status,admin_notes,reviewed_at,reviewed_by,created_at,updated_at";

export const ADMIN_CLIP_COLS =
  "id,performer_key,performer_username,recording_id,owner_id,kind,source,start_sec,duration_sec,score,reason,status,clip_url,clip_mirrors,thumb_url,size_bytes,view_count,like_count,error,segments,created_at,updated_at,deleted_at";

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ADMIN_SEARCH_RE = /^[a-zA-Z0-9_. -]{1,64}$/;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value.trim());
}

export function isMissingRelationError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { code?: string; message?: string };
  if (e.code === "PGRST205" || e.code === "42P01") return true;
  const message = e.message ?? "";
  return (
    /relation .* does not exist/i.test(message) ||
    /could not find the table .*schema cache/i.test(message)
  );
}

export function isUniqueViolation(error: unknown): boolean {
  return (
    Boolean(error) &&
    typeof error === "object" &&
    (error as { code?: string }).code === "23505"
  );
}

export interface ClipReportInput {
  reason: ClipReportReason;
  details: string | null;
}

export function parseClipReportBody(body: unknown): ValidationResult<ClipReportInput> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "Request body must be a JSON object" };
  }
  const input = body as Record<string, unknown>;
  const reason =
    typeof input.reason === "string" ? input.reason.trim().toLowerCase() : "";
  if (!(CLIP_REPORT_REASONS as readonly string[]).includes(reason)) {
    return { ok: false, error: "Choose a valid report reason" };
  }
  const details = typeof input.details === "string" ? input.details.trim() : "";
  if (details.length > CLIP_REPORT_MAX_DETAILS) {
    return {
      ok: false,
      error: `Details cannot exceed ${CLIP_REPORT_MAX_DETAILS} characters`,
    };
  }
  if (reason === "other" && details.length < CLIP_REPORT_OTHER_MIN_DETAILS) {
    return {
      ok: false,
      error: `Please describe the issue (at least ${CLIP_REPORT_OTHER_MIN_DETAILS} characters)`,
    };
  }
  return {
    ok: true,
    value: {
      reason: reason as ClipReportReason,
      details: details || null,
    },
  };
}

export interface ClipReportStatusUpdate {
  status: Exclude<ClipReportStatus, "pending">;
  adminNotes: string | null;
}

export function parseClipReportStatusUpdate(
  body: unknown,
): ValidationResult<ClipReportStatusUpdate> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "Request body must be a JSON object" };
  }
  const input = body as Record<string, unknown>;
  const status =
    typeof input.status === "string" ? input.status.trim().toLowerCase() : "";
  if (!(CLIP_REPORT_STATUS_UPDATES as readonly string[]).includes(status)) {
    return {
      ok: false,
      error: "status must be one of: reviewing, resolved, dismissed",
    };
  }
  const adminNotes =
    typeof input.admin_notes === "string" ? input.admin_notes.trim() : "";
  if (adminNotes.length > CLIP_REPORT_MAX_ADMIN_NOTES) {
    return {
      ok: false,
      error: `Admin notes cannot exceed ${CLIP_REPORT_MAX_ADMIN_NOTES} characters`,
    };
  }
  return {
    ok: true,
    value: {
      status: status as Exclude<ClipReportStatus, "pending">,
      adminNotes: adminNotes || null,
    },
  };
}

export interface ClipModerationInput {
  action: ClipModerationAction;
  note: string | null;
}

export function parseClipModerationAction(
  body: unknown,
): ValidationResult<ClipModerationInput> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "Request body must be a JSON object" };
  }
  const input = body as Record<string, unknown>;
  const action =
    typeof input.action === "string" ? input.action.trim().toLowerCase() : "";
  if (!(CLIP_MODERATION_ACTIONS as readonly string[]).includes(action)) {
    return { ok: false, error: "action must be one of: hide, restore" };
  }
  const note = typeof input.note === "string" ? input.note.trim() : "";
  if (note.length > CLIP_REPORT_MAX_MODERATION_NOTE) {
    return {
      ok: false,
      error: `Note cannot exceed ${CLIP_REPORT_MAX_MODERATION_NOTE} characters`,
    };
  }
  return {
    ok: true,
    value: {
      action: action as ClipModerationAction,
      note: note || null,
    },
  };
}

export interface ClipAdminFilters {
  status: (typeof CLIP_STATUSES)[number] | null;
  kind: (typeof CLIP_KINDS)[number] | null;
  hidden: "only" | "visible" | null;
  q: string | null;
  limit: number;
  offset: number;
}

function queryString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function parseClipAdminFilters(
  query: Record<string, unknown>,
): ValidationResult<ClipAdminFilters> {
  const rawKind = queryString(query.kind).toLowerCase();
  let kind: ClipAdminFilters["kind"] = null;
  if (rawKind && rawKind !== "all") {
    if (!(CLIP_KINDS as readonly string[]).includes(rawKind)) {
      return { ok: false, error: "Invalid kind filter" };
    }
    kind = rawKind as ClipAdminFilters["kind"];
  }

  const rawStatus = queryString(query.status).toLowerCase();
  let status: ClipAdminFilters["status"] = null;
  if (rawStatus && rawStatus !== "all") {
    if (!(CLIP_STATUSES as readonly string[]).includes(rawStatus)) {
      return { ok: false, error: "Invalid status filter" };
    }
    status = rawStatus as ClipAdminFilters["status"];
  }

  const rawHidden = queryString(query.hidden).toLowerCase();
  let hidden: ClipAdminFilters["hidden"] = null;
  if (rawHidden === "1" || rawHidden === "true" || rawHidden === "only") {
    hidden = "only";
  } else if (rawHidden === "0" || rawHidden === "false" || rawHidden === "visible") {
    hidden = "visible";
  } else if (rawHidden && rawHidden !== "all") {
    return { ok: false, error: "Invalid hidden filter" };
  }

  const rawQ = queryString(query.q);
  let q: string | null = null;
  if (rawQ) {
    if (!ADMIN_SEARCH_RE.test(rawQ)) {
      return {
        ok: false,
        error: "Search must be 1–64 characters (letters, numbers, . _ - or spaces)",
      };
    }
    q = rawQ;
  }

  const limitRaw = Number.parseInt(queryString(query.limit), 10);
  const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 100) : 50;
  const offsetRaw = Number.parseInt(queryString(query.offset), 10);
  const offset = Number.isFinite(offsetRaw) ? Math.min(Math.max(offsetRaw, 0), 10_000) : 0;

  return { ok: true, value: { status, kind, hidden, q, limit, offset } };
}
