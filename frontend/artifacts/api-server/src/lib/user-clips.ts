/**
 * Pure validation helpers for user-created clips (Phase 4).
 *
 * The API accepts a recording id plus either `duration_sec` or `end_sec`
 * (start + duration or start + end). Ranges are limited to 5–120 seconds to
 * match the clip worker cut envelope and the DB check constraint.
 */

export const USER_CLIP_MIN_SECONDS = 5;
export const USER_CLIP_MAX_SECONDS = 120;
export const USER_CLIP_KIND = "user_clip";

/** Columns returned to the clip owner by the authenticated API. */
export const USER_CLIP_COLS =
  "id,performer_key,performer_username,recording_id,owner_id,kind,source,start_sec,duration_sec,score,reason,status,clip_url,clip_mirrors,thumb_url,size_bytes,error,created_at,updated_at";

/** Allowed seconds of range-overflow tolerance at the end of a recording. */
export const USER_CLIP_DURATION_TOLERANCE = 0.05;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value.trim());
}

export interface UserClipRange {
  recordingId: string;
  startSec: number;
  durationSec: number;
}

export type UserClipValidation =
  | { ok: true; value: UserClipRange }
  | { ok: false; error: string };

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function readNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * Validate the POST /user/clips body. Returns normalized, rounded seconds or a
 * user-facing error string.
 */
export function parseUserClipBody(body: unknown): UserClipValidation {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "Request body must be a JSON object" };
  }
  const input = body as Record<string, unknown>;

  const recordingId = typeof input.recording_id === "string" ? input.recording_id.trim() : "";
  if (!isUuid(recordingId)) {
    return { ok: false, error: "recording_id must be a valid recording id" };
  }

  if (input.start_sec === undefined || input.start_sec === null) {
    return { ok: false, error: "start_sec is required" };
  }
  const start = readNumber(input.start_sec);
  if (start === null) {
    return { ok: false, error: "start_sec must be a number" };
  }
  if (start < 0) {
    return { ok: false, error: "start_sec must be zero or greater" };
  }

  const hasDuration = input.duration_sec !== undefined && input.duration_sec !== null;
  const hasEnd = input.end_sec !== undefined && input.end_sec !== null;
  if (!hasDuration && !hasEnd) {
    return { ok: false, error: "duration_sec or end_sec is required" };
  }

  let duration: number;
  if (hasDuration) {
    const parsedDuration = readNumber(input.duration_sec);
    if (parsedDuration === null) {
      return { ok: false, error: "duration_sec must be a number" };
    }
    if (hasEnd) {
      const parsedEnd = readNumber(input.end_sec);
      if (parsedEnd === null) {
        return { ok: false, error: "end_sec must be a number" };
      }
      if (Math.abs(start + parsedDuration - parsedEnd) > 0.5) {
        return { ok: false, error: "duration_sec and end_sec disagree" };
      }
    }
    duration = parsedDuration;
  } else {
    const parsedEnd = readNumber(input.end_sec);
    if (parsedEnd === null) {
      return { ok: false, error: "end_sec must be a number" };
    }
    if (parsedEnd <= start) {
      return { ok: false, error: "end_sec must be greater than start_sec" };
    }
    duration = parsedEnd - start;
  }

  if (duration < USER_CLIP_MIN_SECONDS) {
    return { ok: false, error: `Clip duration must be at least ${USER_CLIP_MIN_SECONDS} seconds` };
  }
  if (duration > USER_CLIP_MAX_SECONDS) {
    return { ok: false, error: `Clip duration cannot exceed ${USER_CLIP_MAX_SECONDS} seconds` };
  }

  return {
    ok: true,
    value: {
      recordingId,
      startSec: round2(start),
      durationSec: round2(duration),
    },
  };
}

/**
 * Ensure a validated clip range fits inside the source recording when its
 * duration is known. Recordings with duration 0/null are allowed through.
 */
export function validateClipAgainstRecording(
  range: UserClipRange,
  recordingDurationSec: number | null | undefined,
): UserClipValidation {
  if (
    recordingDurationSec == null ||
    !Number.isFinite(recordingDurationSec) ||
    recordingDurationSec <= 0
  ) {
    return { ok: true, value: range };
  }
  if (range.startSec >= recordingDurationSec) {
    return { ok: false, error: "Start time is beyond the end of the recording" };
  }
  if (range.startSec + range.durationSec > recordingDurationSec + USER_CLIP_DURATION_TOLERANCE) {
    return {
      ok: false,
      error: `Clip must fit within the recording duration (${Math.floor(recordingDurationSec)}s)`,
    };
  }
  return { ok: true, value: range };
}
