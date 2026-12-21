import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-ignore - the edge worker ships as plain JS with no type declarations
import worker from "../../../public/_worker.js";

/**
 * Regression coverage for /api/performers/lookup at the edge.
 *
 * Production only ever runs the Cloudflare worker, and the worker used to have
 * no lookup route: /api/performers/:username matched the literal segment
 * "lookup" and answered with a profile payload (`{performer, recordings}`) that
 * has no `exists` field. The wizard read `!exists` and showed "Performer not
 * found" for every Chaturbate username, including live ones.
 */

const ENV = { SUPABASE_URL: "https://supabase.test", SUPABASE_ANON_KEY: "anon" };
const CTX = { waitUntil() {}, passThroughOnException() {} };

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

function installFetch(routes: Record<string, () => Response>) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      calls.push(url);
      for (const [needle, make] of Object.entries(routes)) {
        if (url.includes(needle)) return make();
      }
      throw new Error(`unexpected fetch: ${url}`);
    }),
  );
  return calls;
}

async function lookup(query: string): Promise<{ status: number; body: any }> {
  const res = await worker.fetch(
    new Request(`https://chuglii.in/api/performers/lookup?${query}`),
    ENV,
    CTX,
  );
  return { status: res.status, body: await res.json() };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("edge /api/performers/lookup", () => {
  it("is answered by the lookup route, not the profile route", async () => {
    const calls = installFetch({
      "/rest/v1/linked_recordings": () => jsonResponse([]),
      "/api/chatvideocontext/": () =>
        jsonResponse({
          room_status: "public",
          broadcaster_username: "abramaandjenny",
          room_title: "hello",
          num_viewers: 42,
        }),
      "/api/biocontext/": () => jsonResponse({ real_name: "Abra and Jenny", follower_count: 1337 }),
    });

    const { status, body } = await lookup("platform=chaturbate&username=abramaandjenny");

    expect(status).toBe(200);
    // The old bug: this payload came back as {performer, recordings, ...}.
    expect(body.performer).toBeUndefined();
    expect(body.recordings).toBeUndefined();
    expect(body.exists).toBe(true);
    expect(body.is_online).toBe(true);
    expect(body.display_name).toBe("Abra and Jenny");
    expect(body.username).toBe("abramaandjenny");
    expect(body.profile_url).toBe("https://www.cb.xxx/abramaandjenny/");
    // And it never fell through to the channel/recording reads of the profile route.
    expect(calls.some((c) => c.includes("/rest/v1/channels"))).toBe(false);
  });

  it("reports a live room the JSON APIs 404 for (blocked datacenter IP)", async () => {
    installFetch({
      "/rest/v1/linked_recordings": () => jsonResponse([]),
      "/api/chatvideocontext/": () => htmlResponse(404),
      "/api/biocontext/": () => htmlResponse(404),
      "/get_edge_hls_url_ajax/": () => jsonResponse({ success: true, room_status: "public" }),
    });

    const { body } = await lookup("platform=chaturbate&username=someone");

    expect(body.exists).toBe(true);
    expect(body.platform_check_failed).toBeUndefined();
  });

  it("only says not-found when the ajax probe explicitly says so", async () => {
    installFetch({
      "/rest/v1/linked_recordings": () => jsonResponse([]),
      "/api/chatvideocontext/": () => htmlResponse(404),
      "/api/biocontext/": () => htmlResponse(404),
      "/get_edge_hls_url_ajax/": () => jsonResponse({ success: false, room_status: "offline" }),
    });

    const { body } = await lookup("platform=chaturbate&username=ghost");

    expect(body.exists).toBe(false);
    expect(body.platform_check_failed).toBeUndefined();
  });

  it("fails open when every probe is blocked", async () => {
    installFetch({
      "/rest/v1/linked_recordings": () => jsonResponse([]),
      "/api/chatvideocontext/": () => htmlResponse(403),
      "/api/biocontext/": () => htmlResponse(403),
      "/get_edge_hls_url_ajax/": () => htmlResponse(403),
    });

    const { status, body } = await lookup("platform=chaturbate&username=someone");

    expect(status).toBe(200);
    expect(body.exists).toBe(false);
    // "could not verify -> manual review", never "performer not found"
    expect(body.platform_check_failed).toBe(true);
  });

  it("treats an archived performer as existing when the platform is unreachable", async () => {
    installFetch({
      "/rest/v1/linked_recordings": () =>
        jsonResponse([
          { thumbnail_url: "https://img3.pixhost.to/x.jpg", timestamp: "2026-12-01T00:00:00Z" },
        ]),
      "/api/chatvideocontext/": () => htmlResponse(403),
      "/api/biocontext/": () => htmlResponse(403),
      "/get_edge_hls_url_ajax/": () => htmlResponse(403),
    });

    const { body } = await lookup("platform=chaturbate&username=archived");

    expect(body.exists).toBe(true);
    expect(body.in_archive).toBe(true);
    expect(body.archive_recording_count).toBe(1);
    expect(body.platform_check_failed).toBe(true);
  });

  it("falls back to the affiliate feed when the room APIs are blocked", async () => {
    installFetch({
      "/rest/v1/linked_recordings": () => jsonResponse([]),
      "/api/chatvideocontext/": () => htmlResponse(403),
      "/api/biocontext/": () => htmlResponse(403),
      "/get_edge_hls_url_ajax/": () => htmlResponse(403),
      "affiliates/api/onlinerooms": () =>
        jsonResponse([
          {
            username: "realperformer",
            display_name: "Real Performer",
            current_show: "public",
            room_subject: "hello there",
            num_users: 17,
            num_followers: 4321,
            image_url: "https://thumb.live.mmcdn.com/ri/realperformer.jpg",
          },
        ]),
    });

    const { body } = await lookup("platform=chaturbate&username=realperformer");

    expect(body.exists).toBe(true);
    expect(body.is_online).toBe(true);
    expect(body.display_name).toBe("Real Performer");
    expect(body.room_title).toBe("hello there");
    expect(body.viewer_count).toBe(17);
    expect(body.follower_count).toBe(4321);
    expect(body.platform_check_failed).toBeUndefined();
  });

  it("stays unverified when the affiliate feed does not list the room", async () => {
    // Absence from the online feed only means "not live right now" — it must
    // never be turned into "Performer not found".
    installFetch({
      "/rest/v1/linked_recordings": () => jsonResponse([]),
      "/api/chatvideocontext/": () => htmlResponse(403),
      "/api/biocontext/": () => htmlResponse(403),
      "/get_edge_hls_url_ajax/": () => htmlResponse(403),
      "affiliates/api/onlinerooms": () =>
        jsonResponse([{ username: "someone_else", current_show: "public" }]),
    });

    const { body } = await lookup("platform=chaturbate&username=offline_performer");

    expect(body.exists).toBe(false);
    expect(body.platform_check_failed).toBe(true);
  });

  it("still reports not-found from an explicit ajax negative without the feed", async () => {
    const calls = installFetch({
      "/rest/v1/linked_recordings": () => jsonResponse([]),
      "/api/chatvideocontext/": () => htmlResponse(404),
      "/api/biocontext/": () => htmlResponse(404),
      "/get_edge_hls_url_ajax/": () => jsonResponse({ success: false, room_status: "offline" }),
      "affiliates/api/onlinerooms": () => jsonResponse([]),
    });

    const { body } = await lookup("platform=chaturbate&username=ghost2");

    expect(body.exists).toBe(false);
    expect(body.platform_check_failed).toBeUndefined();
    // A conclusive answer means the (heavy) feed is never requested.
    expect(calls.some((c) => c.includes("affiliates/api/onlinerooms"))).toBe(false);
  });

  it("asks the Supabase edge function when the feed does not list the room", async () => {
    // Offline rooms are absent from the affiliate feed; the edge function runs
    // outside Cloudflare and can confirm them.
    installFetch({
      "/rest/v1/linked_recordings": () => jsonResponse([]),
      "/api/chatvideocontext/": () => htmlResponse(403),
      "/api/biocontext/": () => htmlResponse(403),
      "/get_edge_hls_url_ajax/": () => htmlResponse(403),
      "affiliates/api/onlinerooms": () => jsonResponse([{ username: "someone_else" }]),
      "/functions/v1/performer-lookup": () =>
        jsonResponse({
          exists: true,
          is_online: false,
          display_name: "Offline Star",
          avatar_url: "https://thumb.live.mmcdn.com/ri/offline_star.jpg",
          follower_count: 900,
          platform: "chaturbate",
          username: "offline_star",
        }),
    });

    const { body } = await lookup("platform=chaturbate&username=offline_star");

    expect(body.exists).toBe(true);
    expect(body.is_online).toBe(false);
    expect(body.display_name).toBe("Offline Star");
    expect(body.follower_count).toBe(900);
    expect(body.platform_check_failed).toBeUndefined();
  });

  it("reports not-found when the edge function positively says the room is gone", async () => {
    installFetch({
      "/rest/v1/linked_recordings": () => jsonResponse([]),
      "/api/chatvideocontext/": () => htmlResponse(403),
      "/api/biocontext/": () => htmlResponse(403),
      "/get_edge_hls_url_ajax/": () => htmlResponse(403),
      "affiliates/api/onlinerooms": () => jsonResponse([]),
      "/functions/v1/performer-lookup": () => jsonResponse({ exists: false, platform: "chaturbate" }),
    });

    const { body } = await lookup("platform=chaturbate&username=gone");

    expect(body.exists).toBe(false);
    expect(body.platform_check_failed).toBeUndefined();
  });

  it("stays unverified when the edge function is inconclusive or down", async () => {
    installFetch({
      "/rest/v1/linked_recordings": () => jsonResponse([]),
      "/api/chatvideocontext/": () => htmlResponse(403),
      "/api/biocontext/": () => htmlResponse(403),
      "/get_edge_hls_url_ajax/": () => htmlResponse(403),
      "affiliates/api/onlinerooms": () => jsonResponse([]),
      "/functions/v1/performer-lookup": () => jsonResponse({ unknown: true, reason: "cb 403" }),
    });

    const { body } = await lookup("platform=chaturbate&username=mystery");

    expect(body.exists).toBe(false);
    expect(body.platform_check_failed).toBe(true);
  });

  it("validates the platform and username", async () => {
    expect((await lookup("username=someone")).status).toBe(400);
    expect((await lookup("platform=onlyfans&username=someone")).status).toBe(400);
    expect((await lookup("platform=chaturbate&username=bad name!")).status).toBe(400);
  });
});
