import { describe, it, expect } from "vitest";
import clipsRouter from "../clips.js";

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
  const layer = clipsRouter.stack.find(
    (l: any) => l.route?.path === path && l.route?.methods?.[method],
  );
  if (!layer?.route) throw new Error(`${method.toUpperCase()} ${path} route not found`);
  const handlers = layer.route.stack.map((s: any) => s.handle);
  return handlers[handlers.length - 1];
}

describe("user clip route validation", () => {
  it("POST /user/clips rejects invalid ranges before touching the database", async () => {
    const handler = handlerFor("post", "/user/clips");
    const res = makeRes();
    await handler(
      {
        user: { id: "user-1" },
        body: { recording_id: "11111111-2222-4333-8444-555555555555", start_sec: 0, duration_sec: 3 },
        log: { error() {}, warn() {} },
      },
      res,
    );
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toContain("at least 5 seconds");
  });

  it("DELETE /user/clips/:id rejects malformed ids", async () => {
    const handler = handlerFor("delete", "/user/clips/:id");
    const res = makeRes();
    await handler(
      {
        user: { id: "user-1" },
        params: { id: "not-a-uuid" },
        log: { error() {}, warn() {} },
      },
      res,
    );
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toBe("Invalid clip id");
  });
});
