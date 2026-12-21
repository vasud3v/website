import { afterEach, describe, expect, it, vi } from "vitest";
import { checkChaturbateApi } from "../performers.js";

/**
 * Regression coverage for the Chaturbate existence check.
 *
 * cb.xxx (the Chaturbate host reachable from serverless/DC IPs) serves 404 to
 * blocked datacenter traffic as well as to unknown rooms, so a single 404 must
 * never be reported as "Performer not found". Only the explicit
 * get_edge_hls_url_ajax JSON answer (`success`) may say that.
 */

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function htmlResponse(status = 200): Response {
  return new Response("<!doctype html><html>Just a moment…</html>", {
    status,
    headers: { "content-type": "text/html" },
  });
}

function installFetch(
  routes: Record<string, () => Response>,
) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      for (const [needle, make] of Object.entries(routes)) {
        if (url.includes(needle)) return make();
      }
      throw new Error(`unexpected fetch: ${url}`);
    }),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("checkChaturbateApi", () => {
  it("treats an ajax success even when the room API 404s", async () => {
    // This is what a blocked datacenter IP looks like: the JSON APIs 404 while
    // the room actually exists.
    installFetch({
      "/api/chatvideocontext/": () => htmlResponse(404),
      "/api/biocontext/": () => htmlResponse(404),
      "/get_edge_hls_url_ajax/": () =>
        jsonResponse({ success: true, room_status: "public" }),
    });

    const result = await checkChaturbateApi("realperformer");
    expect(result?.exists).toBe(true);
    expect(result?.is_online).toBe(true);
  });

  it("returns exists:false when the ajax probe explicitly says success:false", async () => {
    installFetch({
      "/api/chatvideocontext/": () => htmlResponse(404),
      "/api/biocontext/": () => htmlResponse(404),
      "/get_edge_hls_url_ajax/": () =>
        jsonResponse({ success: false, room_status: "offline" }),
    });

    const result = await checkChaturbateApi("ghost");
    expect(result?.exists).toBe(false);
  });

  it("treats a known non-offline room status as existing", async () => {
    installFetch({
      "/api/chatvideocontext/": () => htmlResponse(404),
      "/api/biocontext/": () => htmlResponse(404),
      "/get_edge_hls_url_ajax/": () =>
        jsonResponse({ success: false, room_status: "private" }),
    });

    const result = await checkChaturbateApi("privateperformer");
    expect(result?.exists).toBe(true);
  });

  it("returns unknown (null) when every probe is inconclusive", async () => {
    // Cloudflare challenge / blocked: never conclude "not found".
    installFetch({
      "/api/chatvideocontext/": () => htmlResponse(200),
      "/api/biocontext/": () => htmlResponse(200),
      "/get_edge_hls_url_ajax/": () => htmlResponse(200),
    });

    expect(await checkChaturbateApi("maybeperformer")).toBeNull();
  });

  it("treats a 200 JSON room payload as existing", async () => {
    installFetch({
      "/api/chatvideocontext/": () =>
        jsonResponse({ room_status: "offline", broadcaster_username: "realperformer" }),
      "/api/biocontext/": () => jsonResponse({ real_name: "Real Performer" }),
    });

    const result = await checkChaturbateApi("realperformer");
    expect(result?.exists).toBe(true);
    expect(result?.is_online).toBe(false);
    expect(result?.display_name).toBe("Real Performer");
  });
});
