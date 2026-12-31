import { describe, it, expect } from "vitest";
import clipLikesRouter from "../clip-likes.js";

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

function handlerFor(method: "get" | "post" | "delete", path: string) {
  const layer = clipLikesRouter.stack.find(
    (l: any) => l.route?.path === path && l.route?.methods?.[method],
  );
  if (!layer?.route) throw new Error(`${method.toUpperCase()} ${path} route not found`);
  const handlers = layer.route.stack.map((s: any) => s.handle);
  return handlers[handlers.length - 1];
}

function makeReq(overrides: Record<string, unknown> = {}) {
  return {
    user: { id: "user-1" },
    params: {},
    log: { error() {}, warn() {} },
    ...overrides,
  } as any;
}

describe("clip likes route validation", () => {
  it.each([
    ["get", "/clips/:id/like"],
    ["post", "/clips/:id/like"],
    ["delete", "/clips/:id/like"],
  ] as const)("%s %s requires auth and rejects malformed ids", async (method, path) => {
    const unauth = makeRes();
    await handlerFor(method, path)(makeReq({ user: undefined, params: { id: CLIP_ID } }), unauth);
    expect(unauth.statusCode).toBe(401);

    const badId = makeRes();
    await handlerFor(method, path)(makeReq({ params: { id: "nope" } }), badId);
    expect(badId.statusCode).toBe(400);
    expect(badId.body.error).toBe("Invalid clip id");
  });

  it("uses the expected like route paths", () => {
    const paths = clipLikesRouter.stack
      .map((l: any) => l.route?.path)
      .filter(Boolean);
    expect(paths).toContain("/clips/:id/like");
    expect(CLIP_ID).toMatch(/^[0-9a-f-]{36}$/);
  });
});
