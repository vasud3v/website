import { formatTimecode, parseTimecode } from "./timecode";

export const USER_CLIP_MIN_SECONDS = 5;
export const USER_CLIP_MAX_SECONDS = 120;

/** Accepts `m:ss`, `mm:ss`, `h:mm:ss`, or plain seconds (including decimals). */
export function parseClipTimeInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  return parseTimecode(trimmed);
}

export interface ClipRangeValue {
  startSec: number;
  durationSec: number;
}

export type ClipRangeValidation =
  | { ok: true; value: ClipRangeValue }
  | { ok: false; error: string };

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Client mirror of the API's 5–120s user clip range validation. */
export function validateClipRange(
  startSec: number | null,
  endSec: number | null,
  totalSec?: number | null,
): ClipRangeValidation {
  if (startSec == null || !Number.isFinite(startSec) || startSec < 0) {
    return { ok: false, error: "Enter a valid start time (m:ss or seconds)." };
  }
  if (endSec == null || !Number.isFinite(endSec)) {
    return { ok: false, error: "Enter a valid end time (m:ss or seconds)." };
  }
  if (endSec <= startSec) {
    return { ok: false, error: "End time must be after the start time." };
  }
  if (totalSec != null && Number.isFinite(totalSec) && totalSec > 0) {
    if (startSec >= totalSec) {
      return { ok: false, error: "Start time must be before the end of the recording." };
    }
    if (endSec > totalSec + 0.05) {
      return {
        ok: false,
        error: `End time must be within the recording (${formatTimecode(totalSec)}).`,
      };
    }
  }
  const durationSec = endSec - startSec;
  if (durationSec < USER_CLIP_MIN_SECONDS) {
    return { ok: false, error: `Clip must be at least ${USER_CLIP_MIN_SECONDS} seconds.` };
  }
  if (durationSec > USER_CLIP_MAX_SECONDS) {
    return { ok: false, error: `Clip cannot be longer than ${USER_CLIP_MAX_SECONDS} seconds.` };
  }
  return {
    ok: true,
    value: {
      startSec: round2(startSec),
      durationSec: round2(durationSec),
    },
  };
}
