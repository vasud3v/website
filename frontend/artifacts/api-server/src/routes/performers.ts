import { Router } from "express";
import { GetPerformerParams } from "@workspace/api-zod";
import { supabase, fetchAll } from "../lib/supabase.js";
import { cache } from "../middleware/cache.js";
import { logger } from "../lib/logger.js";
import { resolveGenderBucket } from "../lib/genders.js";
import { enrichWithSite } from "../lib/site-resolver.js";
import { escapeLikePattern } from "../lib/sql-like.js";

const COOKIES = process.env.COOKIES ?? "";
const CB_AFFILIATE = process.env.CHATURBATE_AFFILIATE_CODE || process.env.AFFILIATE_WM || "";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
// Googlebot UA bypasses Cloudflare for Chaturbate (used only for API calls)
const CB_UA = "Googlebot/2.1 (+http://www.google.com/bot.html)";

// â”€â”€â”€ Chaturbate API check â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Uses the internal /get_edge_hls_url_ajax/ endpoint (same as yt-dlp).
// Returns { exists, is_live, room_status }.
// No cookies needed -- works from serverless IPs.
interface ChaturbateCheckResult {
  exists: boolean;
  is_online?: boolean;
  display_name?: string;
  avatar_url?: string;
  room_title?: string;
  viewer_count?: number;
  follower_count?: number;
  last_seen?: string;
  room_status?: string;
}

function formatTimeAgo(isoString: string): string {
  try {
    const diff = Date.now() - new Date(isoString).getTime();
    const mins = Math.floor(diff / 60000);
    if (mins < 1) return "just now";
    if (mins < 60) return `${mins}m ago`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours}h ago`;
    const days = Math.floor(hours / 24);
    if (days < 30) return `${days}d ago`;
    const months = Math.floor(days / 30);
    return `${months}mo ago`;
  } catch {
    return isoString;
  }
}

const KNOWN_CB_STATUSES = new Set(["public", "private", "group_show", "away", "offline", "password protected"]);

// Chaturbate is reached as cb.xxx (the chaturbate.com hostname is unreachable
// from serverless/datacenter IPs). Every probe below stays on this domain.
const CB_HOST = "https://www.cb.xxx";

export async function checkChaturbateApi(
  username: string,
): Promise<ChaturbateCheckResult | null> {
  const slug = encodeURIComponent(username);
  try {
    const headers = {
      "User-Agent": UA,
      Accept: "application/json, text/plain, */*",
      "Accept-Language": "en-US,en;q=0.9",
      Referer: `${CB_HOST}/${slug}/`,
    };

    const [chatVideoRes, bioRes] = await Promise.allSettled([
      fetch(`${CB_HOST}/api/chatvideocontext/${slug}/`, {
        headers,
        signal: AbortSignal.timeout(6000),
      }),
      fetch(`${CB_HOST}/api/biocontext/${slug}/`, {
        headers,
        signal: AbortSignal.timeout(6000),
      }),
    ]);

    let cData: any = null;
    let bData: any = null;

    if (chatVideoRes.status === "fulfilled") {
      const resp = chatVideoRes.value;
      if (resp.status === 403) {
        // Geoblocked or gender-restricted performer (e.g. access-denied)
        try {
          const errBody = (await resp.json()) as { code?: string; ts_context?: { roomName?: string } };
          if (errBody?.code === "access-denied" || errBody?.ts_context?.roomName) {
            return {
              exists: true,
              is_online: false,
              display_name: username,
              avatar_url: `https://thumb.live.mmcdn.com/ri/${slug}.jpg`,
            };
          }
        } catch {}
      }
      if (resp.ok) {
        try {
          cData = await resp.json();
        } catch {
          // 200 with an HTML body = a Cloudflare/Turnstile interstitial, not a
          // real answer. Leave cData null so we fall through to the explicit
          // existence probe below instead of guessing.
        }
      }
      // NOTE: a 404 here is deliberately NOT treated as "does not exist".
      // cb.xxx/Cloudflare also serves 404 to blocked datacenter IPs, and doing
      // so blocked every Chaturbate request with a false "Performer not found".
    }

    if (bioRes.status === "fulfilled" && bioRes.value.ok) {
      try {
        bData = await bioRes.value.json();
      } catch {}
    }

    if (cData) {
      const roomStatus = (cData.room_status ?? "").toLowerCase().trim();
      const isOnline =
        roomStatus === "public" ||
        roomStatus === "private" ||
        roomStatus === "group_show" ||
        roomStatus === "away";
      const displayName =
        (bData?.real_name ?? "").trim() || cData.broadcaster_username || username;
      const roomTitle = (cData.room_title ?? "").trim() || undefined;
      const viewerCount =
        isOnline && typeof cData.num_viewers === "number" ? cData.num_viewers : undefined;
      const followerCount =
        typeof bData?.follower_count === "number" ? bData.follower_count : undefined;
      const lastSeen =
        bData?.time_since_last_broadcast ||
        (bData?.last_broadcast ? formatTimeAgo(bData.last_broadcast) : undefined);
      const avatarUrl =
        (cData.summary_card_image && typeof cData.summary_card_image === "string" && cData.summary_card_image.trim()) ||
        bData?.photo_sets?.[0]?.cover_url ||
        `https://thumb.live.mmcdn.com/ri/${slug}.jpg`;

      return {
        exists: true,
        is_online: isOnline,
        display_name: displayName,
        avatar_url: avatarUrl,
        room_title: roomTitle,
        viewer_count: viewerCount,
        follower_count: followerCount,
        last_seen: lastSeen,
        room_status: roomStatus,
      };
    }

    // Existence probe: get_edge_hls_url_ajax (same endpoint yt-dlp uses).
    // `success` reflects whether the room EXISTS, independent of live state:
    //   existing room (even offline) -> success:true, room_status:"offline"
    //   nonexistent room            -> success:false, room_status:"offline"
    // It also answers with a real status (private/group_show/...) for rooms it
    // cannot stream, which also proves the room exists.
    try {
      const ajaxRes = await fetch(`${CB_HOST}/get_edge_hls_url_ajax/`, {
        method: "POST",
        headers: {
          "User-Agent": CB_UA,
          "X-Requested-With": "XMLHttpRequest",
          Accept: "application/json",
          "Content-Type": "application/x-www-form-urlencoded",
          Referer: `${CB_HOST}/${slug}/`,
        },
        body: `room_slug=${slug}`,
        signal: AbortSignal.timeout(5000),
      });
      if (ajaxRes.ok) {
        const data = (await ajaxRes.json()) as {
          success?: boolean;
          room_status?: string;
        };
        const roomStatus = (data.room_status ?? "").toLowerCase().trim();
        // `success:false` + room_status "offline" is how cb.xxx reports an
        // unknown room; any other known status means the room exists.
        const exists = data.success === true || (KNOWN_CB_STATUSES.has(roomStatus) && roomStatus !== "offline");
        if (exists) {
          const isLive =
            roomStatus === "public" || roomStatus === "group_show" || roomStatus === "private";
          return {
            exists: true,
            is_online: isLive,
            display_name: username,
            avatar_url: `https://thumb.live.mmcdn.com/ri/${slug}.jpg`,
            room_status: roomStatus,
          };
        }
        // Explicit JSON "no such room" -> a reliable negative.
        return { exists: false };
      }
    } catch {}

    // Every probe was inconclusive (blocked / challenged / timed out). Report
    // "unknown" rather than "not found" so the UI offers manual review.
    return null;
  } catch {
    return null;
  }
}

interface StripchatCheckResult {
  exists: boolean;
  is_online?: boolean;
  display_name?: string;
  avatar_url?: string;
}

async function checkStripchatApi(username: string): Promise<StripchatCheckResult | null> {
  try {
    const idRes = await fetch(
      `https://hu.stripchat.com/api/front/users/user-ids/${encodeURIComponent(username)}`,
      {
        headers: {
          "User-Agent": UA,
          Accept: "application/json",
        },
      },
    );
    if (idRes.status === 404) return { exists: false };
    if (!idRes.ok) return null;

    const idData = (await idRes.json()) as { id?: number };
    const modelId = idData?.id;
    if (!modelId) return null;

    try {
      const uniq = Math.random().toString(36).slice(2, 18);
      const camRes = await fetch(
        `https://stripchat.com/api/front/v2/models/${modelId}/cam?uniq=${uniq}`,
        {
          headers: {
            "User-Agent": UA,
            Accept: "application/json, text/plain, */*",
            "Accept-Language": "en-US,en;q=0.9",
            "X-Requested-With": "XMLHttpRequest",
            Origin: "https://stripchat.com",
            Referer: "https://stripchat.com/",
          },
        },
      );
      if (camRes.ok) {
        const camData = (await camRes.json()) as {
          user?: { user?: { username?: string; isOnline?: boolean; isLive?: boolean; previewUrlThumbBig?: string } };
          error?: { code?: string };
        };
        if (camData.error?.code === "NOT_FOUND") return { exists: false };

        const model = camData.user?.user;
        return {
          exists: true,
          is_online: !!(model?.isOnline || model?.isLive),
          display_name: model?.username || username,
          avatar_url: model?.previewUrlThumbBig || undefined,
        };
      }
    } catch {}

    return { exists: true };
  } catch {
    return null;
  }
}

// â”€â”€â”€ Stripchat HTML scraping â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Stripchat pages are massive React SPAs (2-5 MB inline JS/state).
// Stream the response and stop after MAX_STRIPCHAT_BYTES.
const MAX_STRIPCHAT_BYTES = 400_000; // ~400 KB -- isOnline JSON is at ~294 KB

async function fetchStripchatPage(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": UA,
        Accept:
          "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
        Cookie: COOKIES,
      },
    });
    if (!res.ok) return null;
    if (!res.body) return res.text();

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let accumulated = "";
    let totalBytes = 0;

    while (totalBytes < MAX_STRIPCHAT_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      accumulated += decoder.decode(value, { stream: true });
    }
    reader.releaseLock();
    return accumulated;
  } catch {
    return null;
  }
}

function extractMetaContent(html: string, propertyOrName: string): string | null {
  const propRegex = new RegExp(
    `<meta\\s+property=["']${propertyOrName}["']\\s+content=["']([^"']*)["']`,
    "i",
  );
  let match = html.match(propRegex);
  if (match) return match[1];
  const nameRegex = new RegExp(
    `<meta\\s+name=["']${propertyOrName}["']\\s+content=["']([^"']*)["']`,
    "i",
  );
  match = html.match(nameRegex);
  if (match) return match[1];
  const revRegex = new RegExp(
    `<meta\\s+content=["']([^"']*)["']\\s+property=["']${propertyOrName}["']`,
    "i",
  );
  match = html.match(revRegex);
  return match ? match[1] : null;
}

interface LookupResult {
  exists: boolean;
  platform: string;
  username: string;
  display_name?: string;
  avatar_url?: string;
  is_online?: boolean;
  last_seen?: string;
  room_title?: string;
  viewer_count?: number;
  follower_count?: number;
  profile_url: string;
  in_archive: boolean;
  archive_thumbnail?: string | null;
  archive_recording_count?: number;
  archive_last_recording?: string | null;
  platform_check_failed?: boolean;
}

function parseCount(str: string): number {
  const s = str.toLowerCase().replace(/,/g, "");
  if (s.endsWith("m")) return parseFloat(s) * 1_000_000;
  if (s.endsWith("k")) return parseFloat(s) * 1_000;
  return parseFloat(s) || 0;
}

function performerExistsOnStripchat(html: string, username: string): boolean {
  const bodyLower = html.toLowerCase();
  const usernameLower = username.toLowerCase();

  const expectedUrls = [
    `https://stripchat.com/${usernameLower}`,
    `https://www.stripchat.com/${usernameLower}`,
  ];

  // 1. Check og:url meta tag
  const canonical = extractMetaContent(html, "og:url");
  if (canonical) {
    const normalized = canonical.replace(/\/+$/, "").toLowerCase();
    if (expectedUrls.some((u) => normalized === u)) return true;
  }

  // 2. Check <link rel="canonical">
  const canonicalLink = (
    html.match(
      /<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/i,
    ) ||
    html.match(
      /<link[^>]+href=["']([^"']+)["'][^>]+rel=["']canonical["']/i,
    )
  )?.[1];
  if (canonicalLink) {
    const normalized = canonicalLink.replace(/\/+$/, "").toLowerCase();
    if (expectedUrls.some((u) => normalized === u)) return true;
  }

  // 3. Check data attributes
  if (bodyLower.includes(`data-model-username="${usernameLower}"`))
    return true;
  if (bodyLower.includes(`data-username="${usernameLower}"`)) return true;
  if (bodyLower.includes(`data-profile="${usernameLower}"`)) return true;

  // 4. Check for profile links pointing to this exact username
  const profileLinkRegex = new RegExp(
    `href=["']https://stripchat\\.com/${usernameLower}(?:/|"|')`,
    "i",
  );
  if (profileLinkRegex.test(html)) return true;

  // 5. Check twitter:site with matching username + performer-specific og:image
  const twitterSite = extractMetaContent(html, "twitter:site");
  if (twitterSite && twitterSite.toLowerCase().includes(usernameLower)) {
    const ogImage = extractMetaContent(html, "og:image");
    if (ogImage && !ogImage.includes("default") && !ogImage.includes("logo"))
      return true;
  }

  return false;
}

const router = Router();

// â”€â”€â”€ Mirror enrichment â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
const MIRROR_COLS = "id,thumbnail_mirrors,sprite_mirrors,preview_mirrors";

async function fetchMirrors(ids: string[]): Promise<Map<string, any>> {
  const mirrorMap = new Map();
  if (ids.length === 0) return mirrorMap;
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const { data } = await supabase.from("recordings").select(MIRROR_COLS).in("id", chunk);
    if (data) for (const row of data) mirrorMap.set(row.id, row);
  }
  return mirrorMap;
}

async function enrichWithMirrors(rows: any[]): Promise<any[]> {
  const ids = rows.map(r => r.id).filter(Boolean);
  const mirrorMap = await fetchMirrors(ids);
  const withMirrors = rows.map(r => {
    const mirrors = mirrorMap.get(r.id);
    if (!mirrors) return r;
    return { ...r, ...mirrors };
  });
  return enrichWithSite(withMirrors);
}

interface TrackedPerformer {
  username: string;
  display_name: string | null;
  avatar_url: string | null;
  gender: string | null;
  is_live: boolean;
  site: string | null;
  status: string | null;
}

/**
 * Look a performer up in the catalogue / DVR fleet tables.
 *
 * A performer can be known to us — requested, approved, and queued for
 * recording — before the first recording exists. Profile pages used to check
 * only `linked_recordings` and 404 with "Performer not found" for every newly
 * added performer until a capture landed.
 */
async function findTrackedPerformer(username: string): Promise<TrackedPerformer | null> {
  const pattern = escapeLikePattern(username);
  try {
    const [assignmentRes, channelRes, recordingRes] = await Promise.all([
      supabase
        .from("channel_assignments")
        .select("username,site,status,is_live")
        .ilike("username", pattern)
        .limit(1)
        .maybeSingle(),
      supabase
        .from("channels")
        .select("username,avatar_url,real_name,sex")
        .ilike("username", pattern)
        .limit(1)
        .maybeSingle(),
      // Last resort: the performer has recordings, just none with upload links
      // yet (still processing). Without this they would 404 on their own page.
      supabase
        .from("recordings")
        .select("username,gender")
        .ilike("username", pattern)
        .limit(1)
        .maybeSingle(),
    ]);

    const assignment = assignmentRes?.data as
      | { username?: string | null; site?: string | null; status?: string | null; is_live?: boolean | null }
      | null;
    const channel = channelRes?.data as
      | { username?: string | null; avatar_url?: string | null; real_name?: string | null; sex?: string | null }
      | null;
    const recording = recordingRes?.data as
      | { username?: string | null; gender?: string | null }
      | null;

    if (!assignment && !channel && !recording) return null;

    const resolvedName = assignment?.username || channel?.username || recording?.username || username;
    return {
      username: resolvedName,
      display_name: channel?.real_name?.trim() || resolvedName,
      avatar_url: channel?.avatar_url ?? null,
      gender: channel?.sex ?? recording?.gender ?? null,
      is_live: !!assignment?.is_live,
      site: assignment?.site ?? null,
      status: assignment?.status ?? null,
    };
  } catch (err) {
    logger.warn({ err, username }, "tracked-performer lookup failed");
    return null;
  }
}

router.get(
  "/performers/lookup",
  cache({ ttlSeconds: 120, staleSeconds: 300, tags: ["performers", "search"] }),
  async (req, res) => {
    try {
      const platform = (req.query.platform as string)?.toLowerCase();
      const username = (req.query.username as string)?.toLowerCase().trim();

      if (!platform || !username) {
        res
          .status(400)
          .json({ error: "platform and username are required" });
        return;
      }
      if (!["chaturbate", "stripchat"].includes(platform)) {
        res.status(400).json({
          error: 'platform must be "chaturbate" or "stripchat"',
        });
        return;
      }
      // Keep usernames safe for profile URLs and downstream scraper/regex use.
      if (!/^[a-zA-Z0-9_.-]{1,100}$/.test(username)) {
        res.status(400).json({
          error:
            "username must be between 1 and 100 characters containing only letters, numbers, underscores, periods, or hyphens",
        });
        return;
      }

      const profileUrl =
        platform === "chaturbate"
          ? `${CB_HOST}/${username}/${CB_AFFILIATE ? `?campaign=${CB_AFFILIATE}` : ''}`
          : `https://stripchat.com/${username}`;

      const result: LookupResult = {
        exists: false,
        platform,
        username,
        profile_url: profileUrl,
        in_archive: false,
      };

      // 1. Check local archive first
      try {
        const { data: archiveData } = await supabase
          .from("linked_recordings")
          .select(
            "thumbnail_url, sprite_url, preview_url, timestamp, username",
          )
          .eq("username", username)
          
          .order("timestamp", { ascending: false }).order("id", { ascending: false })
          .limit(50);

        if (archiveData && archiveData.length > 0) {
          result.in_archive = true;
          result.archive_recording_count = archiveData.length;
          result.archive_last_recording = archiveData[0].timestamp;
          result.archive_thumbnail =
            archiveData[0].thumbnail_url ||
            archiveData[0].sprite_url ||
            archiveData[0].preview_url ||
            null;
        }
      } catch {
        // Archive check failed, continue with platform check
      }

      // 2. Platform-specific existence check
      if (platform === "chaturbate") {
        const apiResult = await checkChaturbateApi(username);
        if (apiResult) {
          result.exists = apiResult.exists;
          if (apiResult.exists) {
            if (apiResult.is_online !== undefined) result.is_online = apiResult.is_online;
            if (apiResult.display_name) result.display_name = apiResult.display_name;
            if (apiResult.avatar_url) result.avatar_url = apiResult.avatar_url;
            if (apiResult.room_title) result.room_title = apiResult.room_title;
            if (apiResult.viewer_count !== undefined) result.viewer_count = apiResult.viewer_count;
            if (apiResult.follower_count !== undefined) result.follower_count = apiResult.follower_count;
            if (apiResult.last_seen) result.last_seen = apiResult.last_seen;
          } else if (result.in_archive) {
            result.exists = true;
            result.platform_check_failed = true;
          }
          res.json(result);
          return;
        }
        // API failed (both cb.xxx and chaturbate unreachable).
        // If the performer is in our archive, we know they exist.
        // Otherwise set platform_check_failed so the frontend can show a
        // helpful message instead of "Performer not found".
        result.platform_check_failed = true;
        if (result.in_archive) {
          result.exists = true;
        }
        res.json(result);
        return;
      }

      // Stripchat: use official JSON API (two-step via hu.stripchat.com)
      const scApiResult = await checkStripchatApi(username);

      if (scApiResult === null) {
        result.platform_check_failed = true;
        if (result.in_archive) {
          result.exists = true;
        }
        res.json(result);
        return;
      }

      if (!scApiResult.exists) {
        if (result.in_archive) {
          result.exists = true;
          result.platform_check_failed = true;
        } else {
          result.exists = false;
        }
        res.json(result);
        return;
      }

      result.exists = true;
      if (scApiResult.is_online !== undefined) result.is_online = scApiResult.is_online;
      if (scApiResult.display_name) result.display_name = scApiResult.display_name;
      if (scApiResult.avatar_url) result.avatar_url = scApiResult.avatar_url;

      const html = await fetchStripchatPage(profileUrl);
      if (html) {
        if (!result.display_name) {
          result.display_name = extractMetaContent(html, "og:title") || username;
        }
        if (!result.avatar_url) {
          result.avatar_url = extractMetaContent(html, "og:image") ?? undefined;
        }
        const ogDesc = extractMetaContent(html, "og:description");
        if (ogDesc) result.room_title = ogDesc;

        const followerMatch = html.match(/(\d[\d,.]*[kKmM]?)\s*(?:followers?|fans)/i);
        if (followerMatch) result.follower_count = parseCount(followerMatch[1]);

        if (result.is_online && !result.viewer_count) {
          const viewerMatch = html.match(/(\d[\d,]*)\s*(?:viewers?|watching)/i);
          if (viewerMatch) result.viewer_count = parseInt(viewerMatch[1].replace(/,/g, ""), 10);
        }
      }

      res.json(result);
    } catch (err) {
      req.log.error({ err }, "GET /performers/lookup error");
      res.status(500).json({ error: "Lookup failed" });
    }
  },
);

// â”€â”€â”€ Performer list (archive stats per performer) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// PostgREST can't express COUNT(DISTINCT)/DISTINCT ON, so aggregate the view
// rows in JS. Result is cached for 10 minutes.
//
// Thumbnail host preference: pixhost-hosted thumbnails are served to the
// browser through our own /api/media proxy (reachable everywhere the site
// is), while catbox thumbnails load DIRECTLY from the browser and are blocked/
// unreliable on many networks. So for the card image we prefer the newest
// pixhost thumbnail; the newest thumbnail of any host is the fallback.
interface PerformerAgg {
  username: string;
  recording_count: number;
  gender: string | null;
  latest_timestamp: string | null;
  latest_thumbnail: string | null;
  sprite_url: string | null;
  // id of the row chosen for the card image â€” used to fetch its thumbnail
  // mirrors (same image on other hosts) for the fallback chain.
  pickId: string | null;
}

type RowLike = {
  id: string | null;
  username: string | null;
  gender: string | null;
  timestamp: string | null;
  thumbnail_url: string | null;
  sprite_url: string | null;
};

/** Hosts served through the always-reachable /api/media proxy. */
function isProxiedThumbHost(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return host === "pixhost.to" || host.endsWith(".pixhost.to");
  } catch {
    return false;
  }
}

/** Newest of `cur` and `candidate` (by ISO timestamp; null timestamps lose). */
function newerRow(cur: RowLike | null, candidate: RowLike): RowLike {
  if (!cur) return candidate;
  if (!candidate.timestamp) return cur;
  if (!cur.timestamp) return candidate;
  return candidate.timestamp > cur.timestamp ? candidate : cur;
}

async function fetchPerformersViaRpc(): Promise<PerformerAgg[] | null> {
  const { data, error } = await supabase.rpc("get_performer_stats");
  if (error) {
    const code = (error as { code?: string }).code;
    const message = (error as { message?: string }).message ?? "";
    // Compatibility while the database migration rolls out to self-hosted
    // Supabase sessions. Real network/database failures still surface quickly.
    if (
      code === "PGRST202" ||
      code === "42883" ||
      /function.*(?:not found|does not exist)|Could not find the function/i.test(message)
    ) {
      logger.warn("get_performer_stats RPC unavailable â€” falling back to legacy aggregation");
      return null;
    }
    throw error;
  }

  return (data ?? []).map((row: any) => ({
    username: String(row.username ?? ""),
    recording_count: Number(row.recording_count ?? 0),
    gender: row.gender ?? null,
    latest_timestamp: row.latest_timestamp ?? null,
    latest_thumbnail: row.latest_thumbnail ?? null,
    sprite_url: row.sprite_url ?? null,
    pickId: row.pick_id ?? null,
  }));
}

const PERFORMER_AGGREGATION_CACHE_MS = 60_000;
let performerAggregationCache: { value: PerformerAgg[]; expiresAt: number } | null = null;
let performerAggregationInFlight: Promise<PerformerAgg[]> | null = null;

async function fetchPerformers(): Promise<PerformerAgg[]> {
  const now = Date.now();
  if (performerAggregationCache && performerAggregationCache.expiresAt > now) {
    return performerAggregationCache.value;
  }
  if (performerAggregationInFlight) {
    return performerAggregationInFlight;
  }

  // Prefer the database-side aggregate so serverless instances don't
  // transfer every recording row into JavaScript. Keep the paginated query as
  // a safe compatibility fallback until the RPC migration is deployed.
  const pending = (async (): Promise<PerformerAgg[]> => {
    const aggregated = await fetchPerformersViaRpc();
    if (aggregated !== null) return aggregated;

    const { data, error } = await fetchAll((start, end) =>
      supabase
        .from("recordings_with_links")
        .select("id,username,gender,timestamp,thumbnail_url,sprite_url")
        .not("links", "is", "null")
        .range(start, end),
    );
  if (error) throw error;

  const byName = new Map<
    string,
    {
      count: number;
      gender: string | null;
      latestTs: string | null;
      // Most recent row that has any thumbnail at all.
      thumbRow: RowLike | null;
      // Most recent row whose thumbnail is on a proxied (always-reachable) host.
      proxiedThumbRow: RowLike | null;
      // Most recent row overall (sprite_url fallback source).
      latestRow: RowLike | null;
    }
  >();

  for (const r of data ?? []) {
    if (!r.username) continue;
    const row: RowLike = r;
    let agg = byName.get(r.username);
    if (!agg) {
      agg = { count: 0, gender: null, latestTs: null, thumbRow: null, proxiedThumbRow: null, latestRow: null };
      byName.set(r.username, agg);
    }
    agg.count++;
    if (row.gender && !agg.gender) agg.gender = row.gender;
    if (row.timestamp && (!agg.latestTs || row.timestamp > agg.latestTs)) agg.latestTs = row.timestamp;
    if (row.thumbnail_url) {
      agg.thumbRow = newerRow(agg.thumbRow, row);
      if (isProxiedThumbHost(row.thumbnail_url)) {
        agg.proxiedThumbRow = newerRow(agg.proxiedThumbRow, row);
      }
    }
    agg.latestRow = newerRow(agg.latestRow, row);
  }

  const performers: PerformerAgg[] = [];
  for (const [username, agg] of byName) {
    // Card image: newest proxied (pixhost) thumbnail when one exists â€” it is
    // guaranteed to load through /api/media. Otherwise fall back to the most
    // recent thumbnail of any host, then to the newest row's sprite.
    const imgRow = agg.proxiedThumbRow ?? agg.thumbRow ?? agg.latestRow;
    performers.push({
      username,
      recording_count: agg.count,
      gender: agg.gender,
      latest_timestamp: agg.latestTs,
      latest_thumbnail: imgRow?.thumbnail_url ?? imgRow?.sprite_url ?? null,
      // Keep the hover sprite on the same (preferred, proxied) row when it has
      // one, so the avatar and its hover animation are both reachable.
      sprite_url: imgRow?.sprite_url ?? agg.latestRow?.sprite_url ?? null,
      pickId: imgRow?.id ?? null,
    });
  }
  return performers;
  })();
  performerAggregationInFlight = pending;

  try {
    const performers = await pending;
    performerAggregationCache = {
      value: performers,
      expiresAt: Date.now() + PERFORMER_AGGREGATION_CACHE_MS,
    };
    return performers;
  } finally {
    if (performerAggregationInFlight === pending) {
      performerAggregationInFlight = null;
    }
  }
}

// â”€â”€â”€ Mirror fallback chain for the card image â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Mirrors store the SAME image on other hosts ({ Host: url }). Order mirrors
// so a card image keeps showing even when the primary host fails to load:
// pixhost mirrors first (served through our /api/media proxy â€” reachable
// everywhere the site is), then catbox (direct, unreliable on many networks),
// then the rest.
const MIRROR_HOST_PRIORITY = ["Pixhost", "Catbox", "ImgChest", "freeimage.host"];

function buildFallbackImages(
  primary: string | null | undefined,
  mirrors: Record<string, string> | null | undefined,
  sprite: string | null | undefined,
): string[] {
  const out: string[] = [];
  const push = (u: string | null | undefined) => {
    if (u && /^https?:\/\//i.test(u) && !out.includes(u)) out.push(u);
  };
  push(primary);
  if (mirrors && typeof mirrors === "object") {
    for (const host of MIRROR_HOST_PRIORITY) push(mirrors[host]);
    for (const u of Object.values(mirrors)) push(u);
  }
  // Sprite is a different image â€” last resort so the card still has an image.
  push(sprite);
  return out;
}

router.get(
  "/performers",
  cache({
    ttlSeconds: 600,
    staleSeconds: 900,
    tags: ["performers", "recordings", "search"],
  }),
  async (req, res) => {
    try {
      const page = Math.max(
        1,
        parseInt(req.query.page as string) || 1,
      );
      const limit = Math.min(
        100,
        Math.max(1, parseInt(req.query.limit as string) || 24),
      );
      const search = (req.query.search as string) || "";
      const gender = (req.query.gender as string) || "";
      const sort = (req.query.sort as string) || "count";

      let performers = [...(await fetchPerformers())];

      if (gender) {
        const genderMatch = resolveGenderBucket(gender);
        if (genderMatch) {
          performers = performers.filter(
            (p) => p.gender && genderMatch.includes(p.gender),
          );
        }
      }
      if (search) {
        const lower = search.toLowerCase();
        performers = performers.filter((p) => p.username.toLowerCase().includes(lower));
      }

      const totalPerformers = performers.length;

      if (sort === "name") {
        performers.sort((a, b) => a.username.localeCompare(b.username));
      } else {
        performers.sort(
          (a, b) =>
            b.recording_count - a.recording_count ||
            a.username.localeCompare(b.username),
        );
      }

      const offset = (page - 1) * limit;
      const pageRows = performers.slice(offset, offset + limit);
      const totalPages = Math.ceil(totalPerformers / limit) || 1;

      // Mirror fallbacks for the returned page: fetch thumbnail_mirrors of the
      // exact row each performer's card image came from (same image, other
      // hosts) so the card keeps showing an image when a host fails.
      const mirrorMap = await fetchMirrors(
        pageRows.map((p) => p.pickId).filter((id): id is string => !!id),
      );

      res.json({
        performers: pageRows.map((p) => {
          const primary = p.latest_thumbnail || p.sprite_url;
          const mirrors = p.pickId ? mirrorMap.get(p.pickId)?.thumbnail_mirrors ?? null : null;
          return {
            username: p.username,
            recording_count: p.recording_count,
            latest_thumbnail: primary,
            sprite_url: p.sprite_url,
            gender: p.gender,
            latest_timestamp: p.latest_timestamp,
            fallback_images: buildFallbackImages(primary, mirrors, p.sprite_url),
          };
        }),
        total: totalPerformers,
        page,
        limit,
        totalPages,
      });
    } catch (err) {
      req.log.error(
        { err },
        "GET /performers unexpected error",
      );
      res.status(500).json({ error: "Failed to fetch performers" });
    }
  },
);

router.get(
  "/performers/:username",
  cache({
    ttlSeconds: 900,
    staleSeconds: 1800,
    tags: ["performers", "recordings"],
  }),
  async (req, res) => {
    try {
      const parsed = GetPerformerParams.safeParse(req.params);
      if (!parsed.success) {
        res.status(400).json({ error: "Invalid params" });
        return;
      }

      const { username } = parsed.data;

      const SELECT_COLS =
        "id,channel_id,username,filename,timestamp,room_title,tags,viewers,resolution,framerate,filesize,duration,gender,thumbnail_url,sprite_url,embed_url,preview_url,instance_id,created_at,updated_at";
      const { data: validRecordings, error } = await supabase
        .from("linked_recordings")
        .select(SELECT_COLS)
        
        .eq("username", username)
        .order("timestamp", { ascending: false }).order("id", { ascending: false });

      if (error) {
        req.log.error(
          { err: error, username },
          "Supabase error fetching performer",
        );
        res
          .status(500)
          .json({ error: "Failed to fetch performer" });
        return;
      }

      if (validRecordings.length === 0) {
        // Not in the archive yet, but they may still be a performer we track
        // (requested / approved / queued). Return a real profile with zero
        // recordings so the page shows "no recordings yet" instead of a 404.
        const tracked = await findTrackedPerformer(username);
        if (!tracked) {
          res.status(404).json({ error: "Performer not found" });
          return;
        }

        res.json({
          username: tracked.username,
          recording_count: 0,
          gender: tracked.gender,
          display_name: tracked.display_name,
          avatar_url: tracked.avatar_url,
          is_live: tracked.is_live,
          site: tracked.site,
          pool_status: tracked.status,
          in_pool: true,
          recordings: [],
          similar_performers: [],
        });
        return;
      }

      const enriched = await enrichWithMirrors(validRecordings);
      res.json({
        username,
        recording_count: enriched.length,
        gender: enriched[0].gender ?? null,
        recordings: enriched,
      });
    } catch (err) {
      req.log.error(
        { err, username: req.params.username },
        "GET /performers/:username unexpected error",
      );
      res
        .status(500)
        .json({ error: "Failed to fetch performer" });
    }
  },
);

// GET /api/performers/:username/clips — ready clips gallery for a performer.
// Production reads public.clips directly through the public RLS policy; this
// endpoint keeps the same contract for dev/API clients.
router.get(
  "/performers/:username/clips",
  cache({
    ttlSeconds: 300,
    staleSeconds: 600,
    tags: ["performers"],
  }),
  async (req, res) => {
    try {
      const parsed = GetPerformerParams.safeParse(req.params);
      if (!parsed.success) {
        res.status(400).json({ error: "Invalid params" });
        return;
      }
      const limitRaw = Number.parseInt(String(req.query.limit ?? ""), 10);
      const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 60) : 24;
      const performerKey = parsed.data.username.trim().toLowerCase();
      const { data, error } = await supabase
        .from("clips")
        .select(
          "id,performer_key,performer_username,recording_id,kind,source,start_sec,duration_sec,score,reason,status,clip_url,clip_mirrors,thumb_url,size_bytes,created_at,updated_at",
        )
        .eq("performer_key", performerKey)
        .eq("status", "ready")
        .is("deleted_at", null)
        .not("clip_url", "is", null)
        .order("created_at", { ascending: false })
        .limit(limit);

      if (error) {
        req.log.error({ err: error, username: parsed.data.username }, "Supabase error fetching performer clips");
        res.status(500).json({ error: "Failed to fetch performer clips" });
        return;
      }
      const clips = Array.isArray(data) ? data : [];
      res.json({ clips, total: clips.length });
    } catch (err) {
      req.log.error({ err, username: req.params.username }, "GET /performers/:username/clips unexpected error");
      res.status(500).json({ error: "Failed to fetch performer clips" });
    }
  },
);

export default router;