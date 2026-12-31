import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildClipMirrors,
  clipKindLabel,
  fetchPerformerClips,
  fetchPublicClip,
  fetchPublicClips,
  formatClipViews,
  normalizeClipRow,
  type PerformerClip,
} from "../clips";

const baseClip: PerformerClip = {
  id: "c1",
  performer_key: "kittengirlxo",
  performer_username: "KittenGirlXO",
  recording_id: "r1",
  kind: "auto_moment",
  start_sec: 120,
  duration_sec: 15,
  reason: "tip_spike",
  status: "ready",
  clip_url: "https://mew.example/c1.mp4",
  clip_mirrors: { Catbox: "https://catbox.example/c1.mp4", AnonDrop: "https://anon.example/c1.mp4" },
  view_count: 42,
  like_count: 0,
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("clip helpers", () => {
  it("orders mirrors primary first with host priority and dedupes", () => {
    const urls = buildClipMirrors({
      ...baseClip,
      clip_mirrors: {
        Buzzheavier: "https://buzz.example/c1.mp4",
        Catbox: "https://catbox.example/c1.mp4",
        MewPocket: "https://mew.example/c1.mp4",
        AnonDrop: "https://anon.example/c1.mp4",
      },
    });
    expect(urls).toEqual([
      "https://mew.example/c1.mp4",
      "https://catbox.example/c1.mp4",
      "https://anon.example/c1.mp4",
      "https://buzz.example/c1.mp4",
    ]);
  });

  it("labels clip kinds and reaction reasons", () => {
    expect(clipKindLabel({ ...baseClip, kind: "auto_highlight" })).toBe("Spotlight");
    expect(clipKindLabel(baseClip)).toBe("Tip spike");
    expect(clipKindLabel({ ...baseClip, reason: "chat_burst" })).toBe("Chat burst");
    expect(clipKindLabel({ ...baseClip, kind: "user_clip" })).toBe("Fan clip");
  });

  it("fetches ready clips for the lowercased performer and normalizes rows", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify([
          {
            id: "c1",
            performer_key: "kittengirlxo",
            performer_username: "KittenGirlXO",
            recording_id: "r1",
            kind: "auto_moment",
            start_sec: "120.5",
            duration_sec: "15",
            reason: "tip_spike",
            status: "ready",
            clip_url: "https://mew.example/c1.mp4",
            clip_mirrors: {},
            view_count: 73,
            created_at: "2026-12-29T00:00:00Z",
          },
          { id: "bad", clip_url: "" },
        ]),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const clips = await fetchPerformerClips("KittenGirlXO", { limit: 8 });
    expect(clips).toHaveLength(1);
    expect(clips[0].start_sec).toBe(120.5);
    expect(clips[0].duration_sec).toBe(15);
    expect(clips[0].kind).toBe("auto_moment");
    expect(clips[0].view_count).toBe(73);

    const calledUrl = String((fetchMock.mock.calls[0] as unknown as [string])[0]);
    expect(calledUrl).toContain("/rest/v1/clips?");
    expect(calledUrl).toContain("performer_key=eq.kittengirlxo");
    expect(calledUrl).toContain("status=eq.ready");
    expect(calledUrl).toContain("deleted_at=is.null");
    expect(calledUrl).toContain("view_count");
    expect(calledUrl).toContain("limit=8");
  });

  it("returns an empty list when the request fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 500 })));
    await expect(fetchPerformerClips("someone")).resolves.toEqual([]);
  });

  it("formats compact view counts", () => {
    expect(formatClipViews(0)).toBe("0");
    expect(formatClipViews(942)).toBe("942");
    expect(formatClipViews(1000)).toBe("1k");
    expect(formatClipViews(1250)).toBe("1.3k");
    expect(formatClipViews(123456)).toBe("123k");
    expect(formatClipViews(1500000)).toBe("1.5m");
  });

  it("normalizes API clips with recording enrichment and defaults missing views", () => {
    const clip = normalizeClipRow({
      id: "c2",
      performer_key: "someone",
      performer_username: "Someone",
      kind: "user_clip",
      start_sec: 5,
      duration_sec: 10,
      clip_url: "https://mew.example/c2.mp4",
      view_count: "12",
      like_count: "7",
      liked_by_me: true,
      recording: { id: "r2", username: "Someone", room_title: "Live" },
    });
    expect(clip?.view_count).toBe(12);
    expect(clip?.like_count).toBe(7);
    expect(clip?.liked_by_me).toBe(true);
    expect(clip?.recording?.room_title).toBe("Live");
    const fallback = normalizeClipRow({ id: "x", clip_url: "https://x" });
    expect(fallback?.view_count).toBe(0);
    expect(fallback?.like_count).toBe(0);
    expect(fallback?.liked_by_me).toBeUndefined();
  });

  it("fetches the paginated public clip feed from the API", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          clips: [
            {
              id: "c1",
              performer_key: "kittengirlxo",
              performer_username: "KittenGirlXO",
              kind: "showreel",
              start_sec: 0,
              duration_sec: 30,
              clip_url: "https://mew.example/c1.mp4",
              view_count: 10,
              recording: { id: "r1", username: "KittenGirlXO" },
            },
          ],
          total: 30,
          limit: 12,
          offset: 12,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const page = await fetchPublicClips({
      kind: "showreel",
      sort: "popular",
      performer: "kittengirlxo",
      limit: 12,
      offset: 12,
    });
    expect(page.total).toBe(30);
    expect(page.offset).toBe(12);
    expect(page.clips).toHaveLength(1);
    expect(page.clips[0].view_count).toBe(10);
    expect(page.clips[0].recording?.username).toBe("KittenGirlXO");

    const calledUrl = String((fetchMock.mock.calls[0] as unknown as [string])[0]);
    expect(calledUrl).toContain("/api/clips?");
    expect(calledUrl).toContain("kind=showreel");
    expect(calledUrl).toContain("sort=popular");
    expect(calledUrl).toContain("performer=kittengirlxo");
    expect(calledUrl).toContain("offset=12");
  });

  it("returns null for a missing single clip", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 })));
    await expect(fetchPublicClip("11111111-2222-4333-8444-555555555555")).resolves.toBeNull();
  });

  it("requests the trending sort and normalizes recent_views", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          clips: [
            {
              id: "c3",
              performer_key: "kittengirlxo",
              performer_username: "KittenGirlXO",
              kind: "auto_moment",
              start_sec: 10,
              duration_sec: 15,
              clip_url: "https://mew.example/c3.mp4",
              view_count: 100,
              recent_views: 17,
            },
          ],
          total: 1,
          limit: 24,
          offset: 0,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const page = await fetchPublicClips({ sort: "trending", limit: 24, offset: 0 });
    expect(page.clips[0].recent_views).toBe(17);
    expect(page.clips[0].view_count).toBe(100);
    const calledUrl = String((fetchMock.mock.calls[0] as unknown as [string])[0]);
    expect(calledUrl).toContain("sort=trending");

    const fallback = normalizeClipRow({
      id: "c4",
      clip_url: "https://mew.example/c4.mp4",
      kind: "auto_moment",
      start_sec: 0,
      duration_sec: 10,
    });
    expect(fallback?.recent_views).toBeNull();
  });

  it("requests liked sort and forwards an optional access token", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          clips: [
            {
              id: "c5",
              performer_key: "kittengirlxo",
              performer_username: "KittenGirlXO",
              kind: "user_clip",
              start_sec: 0,
              duration_sec: 12,
              clip_url: "https://mew.example/c5.mp4",
              view_count: 4,
              like_count: 9,
              liked_by_me: true,
            },
          ],
          total: 1,
          limit: 24,
          offset: 0,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const page = await fetchPublicClips({ sort: "liked", accessToken: "token-abc" });
    expect(page.clips[0].like_count).toBe(9);
    expect(page.clips[0].liked_by_me).toBe(true);
    const [calledUrl, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(calledUrl).toContain("sort=liked");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer token-abc");
  });
});
