import { describe, expect, it } from "vitest";
import {
  STATUS_CONFIG,
  STATUS_LABEL_DETAIL,
  getLookupOutcome,
  getStatusConfig,
  isLookupBlocking,
} from "../request-constants";

describe("isLookupBlocking", () => {
  it("blocks while the lookup is still in flight", () => {
    expect(isLookupBlocking(undefined, true)).toBe(true);
    expect(isLookupBlocking(null, false)).toBe(true);
  });

  it("allows a verified performer", () => {
    expect(isLookupBlocking({ exists: true, in_archive: false }, false)).toBe(false);
  });

  it("blocks a performer that is already in the archive", () => {
    expect(isLookupBlocking({ exists: true, in_archive: true, archive_recording_count: 3 }, false)).toBe(true);
    // A stale in_archive flag with no recordings must not block.
    expect(isLookupBlocking({ exists: true, in_archive: true, archive_recording_count: 0 }, false)).toBe(false);
  });

  it("allows requests when the platform check failed (manual review path)", () => {
    expect(isLookupBlocking({ exists: false, platform_check_failed: true }, false)).toBe(false);
  });

  it("blocks a definitive not-found result", () => {
    expect(isLookupBlocking({ exists: false, platform_check_failed: false }, false)).toBe(true);
    expect(isLookupBlocking({ exists: false }, false)).toBe(true);
  });
});

describe("getLookupOutcome", () => {
  it("classifies each lookup state", () => {
    expect(getLookupOutcome(undefined, true)).toBe("loading");
    expect(getLookupOutcome(null, false)).toBe("loading");
    expect(getLookupOutcome({ exists: true }, false)).toBe("exists");
    expect(getLookupOutcome({ exists: true, in_archive: true, archive_recording_count: 2 }, false)).toBe("in_archive");
    expect(getLookupOutcome({ exists: false, platform_check_failed: true }, false)).toBe("check_failed");
    expect(getLookupOutcome({ exists: false }, false)).toBe("not_found");
  });

  it("lets the UI unblock a not-found result behind manual confirmation", () => {
    // The wizard computes: blocked = loading | in_archive | (not_found && !override)
    const outcome = getLookupOutcome({ exists: false }, false);
    const blockedWithOverride = outcome === "loading" || outcome === "in_archive" || (outcome === "not_found" && !true);
    expect(blockedWithOverride).toBe(false);
  });
});

describe("request status config", () => {
  it("has a static border utility for every status", () => {
    for (const key of Object.keys(STATUS_CONFIG) as (keyof typeof STATUS_CONFIG)[]) {
      // Tailwind only emits classes it can see in source, so the value must be
      // a complete class string, never built at runtime.
      expect(STATUS_CONFIG[key].border).toMatch(/^border-[a-z]+-\d{3}\/30$/);
      expect(STATUS_CONFIG[key].bg).toMatch(/^bg-[a-z]+-\d{3}\/10$/);
    }
  });

  it("falls back to pending for unknown statuses", () => {
    expect(getStatusConfig("nonsense")).toBe(STATUS_CONFIG.pending);
    expect(STATUS_LABEL_DETAIL.done).toContain("Completed");
  });
});
