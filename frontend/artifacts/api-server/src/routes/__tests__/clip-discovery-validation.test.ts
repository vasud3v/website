import { describe, it, expect } from "vitest";
import clipDiscoveryRouter from "../clip-discovery.js";

const CLIP_ID = "11111111-2222-4333-8444-555555555555";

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

function handlerFor(method: "get" | "post", path: string) {
  const layer = clipDiscoveryRouter.stack.find(
    (l: any) => l.route?.path === path && l.route?.methods?.[method],
  );
  if (!layer?.route) throw new Error(`${method.toUpperCase()} ${path} route not found`);
  const handlers = layer.route.stack.map((s: any) => s.handle);
  return handlers[handlers.length - 1];
}

function makeReq(overrides: Record<string, unknown> = {}) {
  return {
    query: {},
    params: {},
    log: { error() {}, warn() {} },
    ...overrides,
  } as any;
}

describe("clip discovery route validation", () => {
  it("GET /clips rejects invalid filters before DB access", async () => {
    const badKind = makeRes();
    await handlerFor("get", "/clips")(makeReq({ query: { kind: "nope" } }), badKind);
    expect(badKind.statusCode).toBe(400);
    expect(badKind.body.error).toBe("Invalid kind filter");

    const badSort = makeRes();
    await handlerFor("get", "/clips")(makeReq({ query: { sort: "oldest" } }), badSort);
    expect(badSort.statusCode).toBe(400);
    expect(badSort.body.error).toContain("new, popular, trending");

    const badPerformer = makeRes();
    await handlerFor("get", "/clips")(
      makeReq({ query: { performer: "bad,filter()" } }),
      badPerformer,
    );
    expect(badPerformer.statusCode).toBe(400);
    expect(badPerformer.body.error).toBe("Invalid performer filter");
  });

  it("GET /clips/:id rejects malformed ids", async () => {
    const res = makeRes();
    await handlerFor("get", "/clips/:id")(
      makeReq({ params: { id: "not-a-uuid" } }),
      res,
    );
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toBe("Invalid clip id");
  });

  it("POST /clips/:id/view rejects malformed ids", async () => {
    const res = makeRes();
    await handlerFor("post", "/clips/:id/view")(
      makeReq({ params: { id: "nope" } }),
      res,
    );
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toBe("Invalid clip id");
  });

  it("POST /clips/:id/feedback rejects malformed ids and payloads", async () => {
    const badId = makeRes();
    await handlerFor("post", "/clips/:id/feedback")(
      makeReq({ params: { id: "nope" }, body: { watched_ms: 1000 } }),
      badId,
    );
    expect(badId.statusCode).toBe(400);
    expect(badId.body.error).toBe("Invalid clip id");

    const badBody = makeRes();
    await handlerFor("post", "/clips/:id/feedback")(
      makeReq({ params: { id: CLIP_ID }, body: { watched_ms: 0, event_type: "watch" } }),
      badBody,
    );
    expect(badBody.statusCode).toBe(400);
    expect(badBody.body.error).toContain("watched_ms");
  });

  it("has a valid UUID constant for positive-path tests", () => {
    expect(CLIP_ID).toMatch(/^[0-9a-f-]{36}$/);
  });
});
