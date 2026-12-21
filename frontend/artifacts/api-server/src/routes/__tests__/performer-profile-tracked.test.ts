import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * A performer can be known to us — requested, approved, queued for recording —
 * before the first recording exists. GET /performers/:username used to check
 * only `linked_recordings` and return 404 "Performer not found" for every newly
 * added performer. These tests pin the tracked-performer fallback.
 */
const db = vi.hoisted(() => ({ rows: {} as Record<string, any[]> }));

vi.mock("../../lib/supabase.js", () => {
  const makeChain = (table: string) => {
    const rows = () => db.rows[table] ?? [];
    const chain: any = {
      select: () => chain,
      eq: () => chain,
      ilike: () => chain,
      order: () => chain,
      limit: () => chain,
      in: () => chain,
      maybeSingle: async () => ({ data: rows()[0] ?? null, error: null }),
      then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
        Promise.resolve({ data: rows(), error: null }).then(resolve, reject),
    };
    return chain;
  };
  return {
    supabase: { from: (table: string) => makeChain(table) },
    fetchAll: async () => [],
  };
});

import performerRouter from "../performers.js";

function makeRes() {
  const state = { code: 200, body: null as any };
  return {
    get statusCode() { return state.code; },
    get body() { return state.body; },
    status(code: number) { state.code = code; return this; },
    json(payload: unknown) { state.body = payload; return this; },
  };
}

describe("GET /performers/:username for tracked performers", () => {
  let handler: any;

  beforeEach(() => {
    db.rows = {};
    const layer = performerRouter.stack.find(
      (l: any) => l.route?.path === "/performers/:username" && l.route?.methods?.get,
    );
    if (!layer?.route) throw new Error("GET /performers/:username route not found");
    const handlers = layer.route.stack.map((s: any) => s.handle);
    handler = handlers[handlers.length - 1];
  });

  async function invoke(username: string) {
    const res = makeRes();
    await handler(
      {
        method: "GET",
        params: { username },
        query: {},
        log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
      },
      res,
    );
    return res;
  }

  it("returns a zero-recording profile when the performer is queued in the DVR pool", async () => {
    db.rows = {
      channel_assignments: [
        { username: "newperf", site: "chaturbate", status: "claimed", is_live: false },
      ],
      channels: [{ username: "newperf", avatar_url: null, real_name: "New Perf", sex: "female" }],
    };

    const res = await invoke("newperf");

    expect(res.statusCode).toBe(200);
    expect(res.body.username).toBe("newperf");
    expect(res.body.recording_count).toBe(0);
    expect(res.body.recordings).toEqual([]);
    expect(res.body.in_pool).toBe(true);
    expect(res.body.pool_status).toBe("claimed");
    expect(res.body.gender).toBe("female");
  });

  it("still 404s a performer nobody knows about", async () => {
    const res = await invoke("ghost");
    expect(res.statusCode).toBe(404);
    expect(res.body.error).toBe("Performer not found");
  });

  it("resolves a performer known only to the channels catalogue", async () => {
    db.rows = {
      channels: [{ username: "catonly", avatar_url: null, real_name: null, sex: null }],
    };
    const res = await invoke("catonly");
    expect(res.statusCode).toBe(200);
    expect(res.body.recording_count).toBe(0);
    expect(res.body.display_name).toBe("catonly");
  });

  it("resolves a performer whose recordings have no upload links yet", async () => {
    db.rows = {
      recordings: [{ username: "reconly", gender: "male" }],
    };
    const res = await invoke("reconly");
    expect(res.statusCode).toBe(200);
    expect(res.body.recording_count).toBe(0);
    expect(res.body.gender).toBe("male");
  });
});
