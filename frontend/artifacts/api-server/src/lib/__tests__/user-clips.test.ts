import { describe, it, expect } from "vitest";
import {
  isUuid,
  parseUserClipBody,
  validateClipAgainstRecording,
} from "../user-clips.js";

const RECORDING_ID = "11111111-2222-4333-8444-555555555555";

describe("parseUserClipBody", () => {
  it("accepts start + duration and normalizes to 2 decimals", () => {
    const result = parseUserClipBody({
      recording_id: RECORDING_ID,
      start_sec: 12.345,
      duration_sec: 15.678,
    });
    expect(result).toEqual({
      ok: true,
      value: { recordingId: RECORDING_ID, startSec: 12.35, durationSec: 15.68 },
    });
  });

  it("accepts start + end and derives duration", () => {
    const result = parseUserClipBody({
      recording_id: RECORDING_ID,
      start_sec: 30,
      end_sec: 45,
    });
    expect(result).toEqual({
      ok: true,
      value: { recordingId: RECORDING_ID, startSec: 30, durationSec: 15 },
    });
  });

  it("rejects matching duration/end mismatch beyond tolerance", () => {
    const result = parseUserClipBody({
      recording_id: RECORDING_ID,
      start_sec: 10,
      duration_sec: 20,
      end_sec: 40,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("disagree");
  });

  it.each([
    [{ recording_id: RECORDING_ID, start_sec: 0, duration_sec: 4.9 }, "at least 5"],
    [{ recording_id: RECORDING_ID, start_sec: 0, duration_sec: 120.1 }, "cannot exceed 120"],
    [{ recording_id: RECORDING_ID, start_sec: -1, duration_sec: 10 }, "zero or greater"],
    [{ recording_id: RECORDING_ID, start_sec: 10, end_sec: 10 }, "greater than start_sec"],
    [{ recording_id: "not-a-uuid", start_sec: 0, duration_sec: 10 }, "valid recording id"],
    [{ recording_id: RECORDING_ID, start_sec: 0 }, "duration_sec or end_sec"],
    [{ recording_id: RECORDING_ID, duration_sec: 10 }, "start_sec is required"],
    [null, "JSON object"],
  ])("rejects invalid input %j", (body, expected) => {
    const result = parseUserClipBody(body);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain(expected);
  });
});

describe("validateClipAgainstRecording", () => {
  const range = { recordingId: RECORDING_ID, startSec: 90, durationSec: 15 };

  it("passes when recording duration is unknown", () => {
    expect(validateClipAgainstRecording(range, null)).toEqual({ ok: true, value: range });
    expect(validateClipAgainstRecording(range, 0)).toEqual({ ok: true, value: range });
  });

  it("rejects ranges past the end of the recording", () => {
    const result = validateClipAgainstRecording(range, 100);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("fit within");
  });

  it("rejects starts beyond the end of the recording", () => {
    const result = validateClipAgainstRecording({ ...range, startSec: 100 }, 100);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("beyond the end");
  });

  it("accepts ranges that end within tolerance of the recording end", () => {
    expect(validateClipAgainstRecording(range, 105)).toEqual({ ok: true, value: range });
  });
});

describe("isUuid", () => {
  it("accepts canonical UUIDs and rejects garbage", () => {
    expect(isUuid(RECORDING_ID)).toBe(true);
    expect(isUuid("1; drop table clips")).toBe(false);
    expect(isUuid("")).toBe(false);
  });
});
