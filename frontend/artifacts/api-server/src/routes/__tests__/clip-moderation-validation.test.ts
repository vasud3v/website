import { describe, it, expect } from "vitest";
import clipModerationRouter from "../clip-moderation.js";

const CLIP_ID = "11111111-2222-4333-8444-555555555555";
const REPORT_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

function makeRes() {
  const state = { code: 200, body: null as any };
  return {
    get statusCode() {
      return state.code;
    },
    get body() {
      return state.body;
    },
    setHeader() {
      return this;
    },
    status(code: number) {
      state.code = code;
      return this;
    },
    json(payload: unknown) {
      state.body = payload;
      return this;
    },
  };
}

function handlerFor(method: "get" | "post" | "patch" | "delete", path: string) {
  const layer = clipModerationRouter.stack.find(
    (l: any) => l.route?.path === path && l.route?.methods?.[method],
  );
  if (!layer?.route) throw new Error(`${method.toUpperCase()} ${path} route not found`);
  const handlers = layer.route.stack.map((s: any) => s.handle);
  return handlers[handlers.length - 1];
}

function makeReq(overrides: Record<string, unknown> = {}) {
  return {
    user: { id: "admin-1" },
    body: {},
    query: {},
    params: {},
    log: { error() {}, warn() {} },
    ...overrides,
  } as any;
}

describe("clip moderation route validation", () => {
  it("POST /clips/:id/report rejects malformed clip ids", async () => {
    const res = makeRes();
    await handlerFor("post", "/clips/:id/report")(
      makeReq({ params: { id: "not-a-uuid" }, body: { reason: "spam" } }),
      res,
    );
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toBe("Invalid clip id");
  });

  it("POST /clips/:id/report rejects invalid report bodies before DB access", async () => {
    const res = makeRes();
    await handlerFor("post", "/clips/:id/report")(
      makeReq({ params: { id: CLIP_ID }, body: { reason: "other", details: "x" } }),
      res,
    );
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toContain("at least 10 characters");
  });

  it("GET /admin/clip-reports rejects invalid status filters", async () => {
    const res = makeRes();
    await handlerFor("get", "/admin/clip-reports")(
      makeReq({ query: { status: "bogus" } }),
      res,
    );
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toContain("pending, reviewing, resolved, dismissed");
  });

  it("PATCH /admin/clip-reports/:id rejects invalid ids and statuses", async () => {
    const badId = makeRes();
    await handlerFor("patch", "/admin/clip-reports/:id")(
      makeReq({ params: { id: "nope" }, body: { status: "resolved" } }),
      badId,
    );
    expect(badId.statusCode).toBe(400);
    expect(badId.body.error).toBe("Invalid report id");

    const badStatus = makeRes();
    await handlerFor("patch", "/admin/clip-reports/:id")(
      makeReq({ params: { id: REPORT_ID }, body: { status: "pending" } }),
      badStatus,
    );
    expect(badStatus.statusCode).toBe(400);
    expect(badStatus.body.error).toContain("reviewing, resolved, dismissed");
  });

  it("GET /admin/clips rejects invalid filters before DB access", async () => {
    const res = makeRes();
    await handlerFor("get", "/admin/clips")(
      makeReq({ query: { kind: "bad_kind" } }),
      res,
    );
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toBe("Invalid kind filter");
  });

  it("PATCH /admin/clips/:id rejects malformed ids and actions", async () => {
    const badId = makeRes();
    await handlerFor("patch", "/admin/clips/:id")(
      makeReq({ params: { id: "nope" }, body: { action: "hide" } }),
      badId,
    );
    expect(badId.statusCode).toBe(400);
    expect(badId.body.error).toBe("Invalid clip id");

    const badAction = makeRes();
    await handlerFor("patch", "/admin/clips/:id")(
      makeReq({ params: { id: CLIP_ID }, body: { action: "delete" } }),
      badAction,
    );
    expect(badAction.statusCode).toBe(400);
    expect(badAction.body.error).toContain("hide, restore");
  });
});
