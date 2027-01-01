import { describe, it, expect } from "vitest";
import {
  buildClipViewerKey,
  isMissingClipViewSchemaError,
  isMissingFeedbackSchemaError,
  isMissingLikeSchemaError,
  isMissingTrendingRpcError,
  isMissingViewDedupSchemaError,
  parseClipFeedbackPayload,
  parsePublicClipFilters,
  utcDateKey,
  PUBLIC_CLIP_COLS,
  PUBLIC_CLIP_DEFAULT_LIMIT,
  PUBLIC_CLIP_MAX_LIMIT,
  TRENDING_WINDOW_DAYS,
} from "../clip-discovery.js";

describe("parsePublicClipFilters", () => {
  it("uses defaults for empty queries", () => {
    expect(parsePublicClipFilters({})).toEqual({
      ok: true,
      value: {
        kind: null,
        sort: "new",
        performer: null,
        limit: PUBLIC_CLIP_DEFAULT_LIMIT,
        offset: 0,
      },
    });
  });

  it("normalizes valid filters and clamps paging", () => {
    expect(
      parsePublicClipFilters({
        kind: "user_clip",
        sort: "POPULAR",
        performer: "KittenGirlXO",
        limit: "999",
        offset: "-10",
      }),
    ).toEqual({
      ok: true,
      value: {
        kind: "user_clip",
        sort: "popular",
        performer: "kittengirlxo",
        limit: PUBLIC_CLIP_MAX_LIMIT,
        offset: 0,
      },
    });
  });

  it("accepts the trending sort (Phase 7)", () => {
    const result = parsePublicClipFilters({ sort: "Trending", kind: "showreel" });
    expect(result).toEqual({
      ok: true,
      value: {
        kind: "showreel",
        sort: "trending",
        performer: null,
        limit: PUBLIC_CLIP_DEFAULT_LIMIT,
        offset: 0,
      },
    });
  });

  it("accepts the liked sort and includes like_count in public columns (Phase 8)", () => {
    const result = parsePublicClipFilters({ sort: "Liked" });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.sort).toBe("liked");
    expect(PUBLIC_CLIP_COLS).toContain("like_count");
  });

  it("treats kind=all as no kind filter", () => {
    expect(parsePublicClipFilters({ kind: "all" })).toEqual({
      ok: true,
      value: {
        kind: null,
        sort: "new",
        performer: null,
        limit: PUBLIC_CLIP_DEFAULT_LIMIT,
        offset: 0,
      },
    });
  });

  it.each([
    [{ kind: "bad" }, "Invalid kind filter"],
    [{ sort: "oldest" }, "sort must be one of: new, popular, trending"],
    [{ performer: "bad,filter()" }, "Invalid performer filter"],
  ])("rejects invalid filters %j", (query, expected) => {
    const result = parsePublicClipFilters(query);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain(expected);
  });
});

describe("isMissingClipViewSchemaError", () => {
  it("detects missing view column and missing RPC", () => {
    expect(isMissingClipViewSchemaError({ code: "42703" })).toBe(true);
    expect(isMissingClipViewSchemaError({ code: "PGRST202" })).toBe(true);
    expect(
      isMissingClipViewSchemaError({
        message: 'column "view_count" does not exist',
      }),
    ).toBe(true);
    expect(
      isMissingClipViewSchemaError({
        message: "Could not find the function public.increment_clip_view",
      }),
    ).toBe(true);
    expect(isMissingClipViewSchemaError({ code: "23505" })).toBe(false);
    expect(isMissingClipViewSchemaError(null)).toBe(false);
  });
});

describe("Phase 7 schema fallbacks", () => {
  it("recognizes missing trending RPC but not a missing view column", () => {
    expect(
      isMissingTrendingRpcError({
        code: "PGRST202",
        message: "Could not find the function public.get_trending_clips",
      }),
    ).toBe(true);
    expect(
      isMissingTrendingRpcError({ code: "42883", message: "function does not exist" }),
    ).toBe(true);
    expect(
      isMissingTrendingRpcError({
        code: "42703",
        message: 'column "view_count" does not exist',
      }),
    ).toBe(false);
    expect(isMissingTrendingRpcError({ code: "08006" })).toBe(false);
    expect(isMissingTrendingRpcError(null)).toBe(false);
  });

  it("recognizes missing view-dedup RPC/table", () => {
    expect(
      isMissingViewDedupSchemaError({
        code: "PGRST202",
        message: "Could not find the function public.record_clip_view",
      }),
    ).toBe(true);
    expect(
      isMissingViewDedupSchemaError({
        code: "42P01",
        message: 'relation "public.clip_views" does not exist',
      }),
    ).toBe(true);
    expect(
      isMissingViewDedupSchemaError({
        code: "42703",
        message: 'column "view_count" does not exist',
      }),
    ).toBe(false);
    expect(isMissingViewDedupSchemaError({ code: "23505" })).toBe(false);
  });

  it("recognizes missing likes schema/table errors", () => {
    expect(isMissingLikeSchemaError({ code: "42P01" })).toBe(true);
    expect(isMissingLikeSchemaError({ code: "42703" })).toBe(true);
    expect(isMissingLikeSchemaError({ message: 'relation "public.clip_likes" does not exist' })).toBe(true);
    expect(isMissingLikeSchemaError({ code: "23505" })).toBe(false);
    expect(isMissingLikeSchemaError(null)).toBe(false);
  });

  it("exposes the trending window constant", () => {
    expect(TRENDING_WINDOW_DAYS).toBe(7);
  });
});

describe("parseClipFeedbackPayload", () => {
  it("derives and clamps completion from watched/duration", () => {
    const result = parseClipFeedbackPayload({
      watched_ms: 7000,
      duration_ms: 15000,
      placement: "Modal",
    });
    expect(result).toEqual({
      ok: true,
      value: {
        event_type: "watch",
        watched_ms: 7000,
        duration_ms: 15000,
        completion_pct: 0.467,
        placement: "modal",
      },
    });
  });

  it("clamps over-complete and out-of-range values", () => {
    const result = parseClipFeedbackPayload({
      event_type: "complete",
      watched_ms: 30000,
      duration_ms: 15000,
      completion_pct: 4,
      placement: "bad placement!",
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.completion_pct).toBe(1);
      expect(result.value.placement).toBe("unknown");
    }
  });

  it.each([
    [null, "Invalid feedback payload"],
    [{ watched_ms: 0, duration_ms: 15000, event_type: "watch" }, "watched_ms"],
    [{ watched_ms: -5, duration_ms: 15000 }, "watched_ms"],
    [{ watched_ms: 1000, duration_ms: -1 }, "duration_ms"],
    [{ watched_ms: 1000, event_type: "hover" }, "event_type"],
  ])("rejects invalid payload %j", (payload, expected) => {
    const result = parseClipFeedbackPayload(payload);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain(expected);
  });
});

describe("isMissingFeedbackSchemaError", () => {
  it("detects unapplied migration 044 errors only", () => {
    expect(isMissingFeedbackSchemaError({ code: "42P01" })).toBe(true);
    expect(isMissingFeedbackSchemaError({ code: "PGRST205" })).toBe(true);
    expect(
      isMissingFeedbackSchemaError({ message: 'relation "public.clip_feedback" does not exist' }),
    ).toBe(true);
    expect(isMissingFeedbackSchemaError({ code: "23505" })).toBe(false);
    expect(isMissingFeedbackSchemaError({ message: "duplicate key value" })).toBe(false);
    expect(isMissingFeedbackSchemaError(null)).toBe(false);
  });
});

describe("clip viewer key", () => {
  it("derives UTC day keys", () => {
    expect(utcDateKey(new Date("2026-12-29T23:59:59Z"))).toBe("2026-12-29");
  });

  it("is stable for the same inputs and rotates by day, IP, UA, or salt", () => {
    const base = buildClipViewerKey("203.0.113.5", "TestBrowser/1.0", "2026-12-29", "salt");
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    expect(buildClipViewerKey(" 203.0.113.5 ", "TestBrowser/1.0", "2026-12-29", "salt")).toBe(base);
    expect(buildClipViewerKey("203.0.113.6", "TestBrowser/1.0", "2026-12-29", "salt")).not.toBe(base);
    expect(buildClipViewerKey("203.0.113.5", "OtherUA", "2026-12-29", "salt")).not.toBe(base);
    expect(buildClipViewerKey("203.0.113.5", "TestBrowser/1.0", "2026-12-30", "salt")).not.toBe(base);
    expect(buildClipViewerKey("203.0.113.5", "TestBrowser/1.0", "2026-12-29", "other")).not.toBe(base);
  });
});
