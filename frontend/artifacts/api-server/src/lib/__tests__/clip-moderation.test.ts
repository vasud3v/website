import { describe, it, expect } from "vitest";
import {
  isMissingRelationError,
  isUniqueViolation,
  parseClipAdminFilters,
  parseClipModerationAction,
  parseClipReportBody,
  parseClipReportStatusUpdate,
} from "../clip-moderation.js";

describe("parseClipReportBody", () => {
  it("accepts a valid reason with optional details", () => {
    expect(parseClipReportBody({ reason: "privacy" })).toEqual({
      ok: true,
      value: { reason: "privacy", details: null },
    });
    expect(parseClipReportBody({ reason: "consent", details: "  not consented  " })).toEqual({
      ok: true,
      value: { reason: "consent", details: "not consented" },
    });
  });

  it("normalizes reason case and requires details for other", () => {
    expect(parseClipReportBody({ reason: "OTHER", details: "short" }).ok).toBe(false);
    expect(
      parseClipReportBody({ reason: "other", details: "This clip is unrelated spam." }),
    ).toEqual({
      ok: true,
      value: { reason: "other", details: "This clip is unrelated spam." },
    });
  });

  it.each([
    [null, "JSON object"],
    [{}, "valid report reason"],
    [{ reason: "boring" }, "valid report reason"],
    [{ reason: "spam", details: "x".repeat(2001) }, "cannot exceed 2000"],
  ])("rejects invalid report body %j", (body, expected) => {
    const result = parseClipReportBody(body);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain(expected);
  });
});

describe("parseClipReportStatusUpdate", () => {
  it("accepts review statuses and trims notes", () => {
    expect(parseClipReportStatusUpdate({ status: "resolved", admin_notes: "  hidden  " })).toEqual({
      ok: true,
      value: { status: "resolved", adminNotes: "hidden" },
    });
  });

  it.each([
    [{ status: "pending" }, "reviewing, resolved, dismissed"],
    [{ status: "nope" }, "reviewing, resolved, dismissed"],
    [{ status: "resolved", admin_notes: "x".repeat(3001) }, "cannot exceed 3000"],
    [null, "JSON object"],
  ])("rejects invalid report update %j", (body, expected) => {
    const result = parseClipReportStatusUpdate(body);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain(expected);
  });
});

describe("parseClipModerationAction", () => {
  it("accepts hide/restore with optional note", () => {
    expect(parseClipModerationAction({ action: "HIDE", note: " policy " })).toEqual({
      ok: true,
      value: { action: "hide", note: "policy" },
    });
    expect(parseClipModerationAction({ action: "restore" })).toEqual({
      ok: true,
      value: { action: "restore", note: null },
    });
  });

  it.each([
    [{ action: "delete" }, "hide, restore"],
    [{ action: "hide", note: "x".repeat(1001) }, "cannot exceed 1000"],
    [null, "JSON object"],
  ])("rejects invalid moderation action %j", (body, expected) => {
    const result = parseClipModerationAction(body);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain(expected);
  });
});

describe("parseClipAdminFilters", () => {
  it("uses defaults and normalizes valid filters", () => {
    expect(parseClipAdminFilters({})).toEqual({
      ok: true,
      value: { status: null, kind: null, hidden: null, q: null, limit: 50, offset: 0 },
    });
    expect(
      parseClipAdminFilters({
        kind: "user_clip",
        status: "ready",
        hidden: "1",
        q: "kitten_xo",
        limit: "500",
        offset: "-5",
      }),
    ).toEqual({
      ok: true,
      value: {
        kind: "user_clip",
        status: "ready",
        hidden: "only",
        q: "kitten_xo",
        limit: 100,
        offset: 0,
      },
    });
  });

  it("treats all/visible as no filter", () => {
    expect(
      parseClipAdminFilters({ kind: "all", status: "all", hidden: "visible" }),
    ).toEqual({
      ok: true,
      value: { status: null, kind: null, hidden: "visible", q: null, limit: 50, offset: 0 },
    });
  });

  it.each([
    [{ kind: "bad" }, "Invalid kind"],
    [{ status: "deleted" }, "Invalid status"],
    [{ hidden: "maybe" }, "Invalid hidden"],
    [{ q: "bad,filter()" }, "Search must be"],
  ])("rejects invalid admin filters %j", (query, expected) => {
    const result = parseClipAdminFilters(query);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain(expected);
  });
});

describe("supabase error helpers", () => {
  it("detects missing relation errors", () => {
    expect(isMissingRelationError({ code: "42P01" })).toBe(true);
    expect(isMissingRelationError({ code: "PGRST205" })).toBe(true);
    expect(
      isMissingRelationError({ message: 'relation "public.clip_reports" does not exist' }),
    ).toBe(true);
    expect(isMissingRelationError({ code: "23505", message: "duplicate key" })).toBe(false);
  });

  it("detects unique violations", () => {
    expect(isUniqueViolation({ code: "23505" })).toBe(true);
    expect(isUniqueViolation({ code: "42P01" })).toBe(false);
    expect(isUniqueViolation(null)).toBe(false);
  });
});
