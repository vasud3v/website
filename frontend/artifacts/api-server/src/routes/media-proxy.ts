import { Router } from "express";
import https from "node:https";
import http from "node:http";
import { Resolver, lookup as systemLookup } from "node:dns/promises";
import net from "node:net";
import { Readable } from "node:stream";
import { createDecipheriv } from "node:crypto";
import {
  getImageFromRedis,
  setImageInRedis,
  getTransformFromRedis,
  setTransformInRedis,
  getDnsFromRedis,
  setDnsInRedis,
  isFailureInRedis,
  markFailureInRedis,
} from "../lib/media-cache.js";
import { rewritePlaylistUris } from "../lib/hls-playlist.js";

// Connection pooling: reuse TLS/TCP connections to upstream hosts instead of
// opening a fresh handshake for every thumbnail. Without this, a burst of
// first-screen thumbnails each paid a full TCP+TLS handshake, which slow hosts
// throttle and which dominated the ~5-7s cold first-load time.
const UPSTREAM_AGENT_HTTPS = new https.Agent({
  keepAlive: true,
  maxSockets: 64,
  maxFreeSockets: 16,
  keepAliveMsecs: 1000,
});
const UPSTREAM_AGENT_HTTP = new http.Agent({
  keepAlive: true,
  maxSockets: 64,
  maxFreeSockets: 16,
  keepAliveMsecs: 1000,
});

// ─── Configuration ────────────────────────────────────────────────

const CONNECTION_TIMEOUT_MS = 20_000;
// Images must not hang for the full connection timeout — a thumbnail that slow
// is effectively broken for UX. Fail (and fall back to the placeholder) faster
// so the per-host gate slot frees up for the next thumbnail.
const IMAGE_TIMEOUT_MS = 8_000;
const MAX_RETRIES = 3;
const BASE_RETRY_DELAY_MS = 500;
const MAX_REDIRECTS = 5;

// ─── Per-request wall-clock budget ───────────────────────────────────
// The whole request — host-gate wait, DNS, and every retry — must finish before
// the origin/CDN tears a slow function down. Cloudflare in front of the Vercel
// origin reports 520/524 when the connection resets mid-flight, and Vercel caps
// invocation duration anyway: with 12–20s socket timeouts x 4 attempts + backoff
// a slow pixhost fetch could hold the connection open ~90s. These budgets keep
// every invocation short enough to complete normally, while still leaving room
// for a couple of healthy retries on a server that responds in a second or two.
const IMAGE_BUDGET_MS = 25_000;
const VIDEO_BUDGET_MS = 50_000;

// ─── Per-host upstream worker pool ────────────────────────────────────
// The browser may ask for a whole page of thumbnails at once; if each request
// opened its own upstream connection, hosts like pixhost would see a burst and
// rate-limit (429) or drop HTTP/2 streams. Instead every upstream fetch goes
// through a per-host gate: at most HOST_MAX_CONCURRENT in flight, with a small
// minimum gap between connection starts. Clients hit OUR origin as fast as they
// want (HTTP/2 multiplexed, cached immutable); pixhost only ever sees a smooth,
// parallel-but-bounded stream.
const HOST_MAX_CONCURRENT = 10;
const HOST_START_INTERVAL_MS = 20;

interface HostGate {
  active: number;
  lastStart: number;
  waiters: Array<() => void>;
  timer: NodeJS.Timeout | null;
}

const hostGates = new Map<string, HostGate>();

function getHostGate(host: string): HostGate {
  let gate = hostGates.get(host);
  if (!gate) {
    gate = { active: 0, lastStart: 0, waiters: [], timer: null };
    hostGates.set(host, gate);
  }
  return gate;
}

function releaseHostGate(gate: HostGate): void {
  gate.active--;
  scheduleHostGate(gate);
}

function scheduleHostGate(gate: HostGate): void {
  if (gate.timer) return;
  const tryStart = () => {
    gate.timer = null;
    if (gate.waiters.length === 0 || gate.active >= HOST_MAX_CONCURRENT) return;
    const now = Date.now();
    const wait = Math.max(0, gate.lastStart + HOST_START_INTERVAL_MS - now);
    if (wait > 0) {
      gate.timer = setTimeout(tryStart, wait);
      return;
    }
    gate.lastStart = now;
    gate.active++;
    const next = gate.waiters.shift();
    next?.();
    if (gate.waiters.length)
      gate.timer = setTimeout(tryStart, HOST_START_INTERVAL_MS);
  };
  gate.timer = setTimeout(tryStart, 0);
}

/**
 * Resolve once this host has a free upstream slot. Returns a release fn, or
 * null if no slot freed up within `timeoutMs` — a request queued behind hung
 * fetches must fail fast (and fall back) instead of burning the whole request
 * budget waiting in line.
 */
function acquireHostGate(
  host: string,
  timeoutMs: number = Number.POSITIVE_INFINITY,
): Promise<(() => void) | null> {
  const gate = getHostGate(host);
  let settled = false;
  let timer: NodeJS.Timeout | null = null;
  return new Promise((resolve) => {
    const finish = (value: (() => void) | null) => {
      if (settled) {
        // A waiter that fires after the deadline already resolved still hands
        // us a slot — release it immediately so the gate counter stays correct.
        if (value) value();
        return;
      }
      settled = true;
      if (timer !== null) clearTimeout(timer);
      resolve(value);
    };
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => finish(null), timeoutMs);
    }
    gate.waiters.push(() => finish(() => releaseHostGate(gate)));
    scheduleHostGate(gate);
  });
}

// ─── HLS segment cache + read-ahead prefetch ───────────────────────────────
// The live feature's upstream segment CDNs are slow (~0.15 MB/s measured —
// barely above playback realtime). hls.js fetches segments strictly one at a
// time, so a single slow segment stalls playback. Two fixes:
//   1. A DEDICATED segment cache — separate from the thumbnail cache above so
//      grid-image churn can never evict media. Long TTL + byte budget: the
//      streams are loops, so viewers re-request the same segments every cycle
//      and 2nd-loop onward is served from RAM.
//   2. Read-ahead prefetch: when a playlist is served we remember its segment
//      order; whenever a segment is served the NEXT few are fetched in parallel
//      in the background, turning the client's serial slow fetches into
//      server-side parallel ones. The per-host gate allows 10 concurrent.

const SEGMENT_MEM_TTL_MS = 2 * 60 * 60_000;
const SEGMENT_MEM_MAX_BYTES = 256 * 1024 * 1024;
const SEGMENT_MEM_MAX_ENTRIES = 4000;
const SEGMENT_MAX_BYTES = 12 * 1024 * 1024; // never cache absurd bodies
const SEGMENT_TIMEOUT_MS = 20_000; // slow origin — be patient
const PREFETCH_ON_PLAYLIST = 8;
// Measured: the origin throttles PER CONNECTION (~1.6s/segment) but scales
// near-linearly with parallel connections (~0.31s/segment at 6-way). So keep
// a deep read-ahead window: by the time the player finishes segment i, the
// next dozen are already in RAM and the client's fetch is instant.
const PREFETCH_READAHEAD = 12;
const PREFETCH_MAX_CONCURRENT = 6;

interface CachedSegment {
  buffer: Buffer;
  contentType: string;
  expires: number;
}

const segmentMemCache = new Map<string, CachedSegment>();
let segmentCacheBytes = 0;
const segmentInflight = new Map<string, Promise<CachedSegment | null>>();
const prefetchActive = new Set<string>();
let prefetchRunning = 0;
const prefetchWaiters: Array<() => void> = [];

async function acquirePrefetchSlot(): Promise<() => void> {
  if (prefetchRunning < PREFETCH_MAX_CONCURRENT) {
    prefetchRunning += 1;
    return () => {
      prefetchRunning -= 1;
      const next = prefetchWaiters.shift();
      if (next) next();
    };
  }
  return new Promise((resolve) => {
    prefetchWaiters.push(() => {
      prefetchRunning += 1;
      resolve(() => {
        prefetchRunning -= 1;
        const next = prefetchWaiters.shift();
        if (next) next();
      });
    });
  });
}

// playlist base directory → ordered segment URLs (TTL-bound) + O(1) url→index
const playlistSegments = new Map<
  string,
  { urls: string[]; index: Map<string, number>; expires: number }
>();

function isHlsSegmentUrl(u: URL): boolean {
  return /\.ts$|\.key$/i.test(u.pathname);
}

function cacheSegment(url: string, buf: Buffer, contentType: string): void {
  if (buf.length > SEGMENT_MAX_BYTES) return;
  const prev = segmentMemCache.get(url);
  if (prev) {
    segmentCacheBytes -= prev.buffer.length;
    segmentMemCache.delete(url);
  }
  segmentMemCache.set(url, {
    buffer: buf,
    contentType,
    expires: Date.now() + SEGMENT_MEM_TTL_MS,
  });
  segmentCacheBytes += buf.length;
  // LRU-ish: evict oldest until under budget. Map iteration is insertion
  // order; re-inserting on hit (below) keeps hot segments at the back.
  while (
    (segmentCacheBytes > SEGMENT_MEM_MAX_BYTES ||
      segmentMemCache.size > SEGMENT_MEM_MAX_ENTRIES) &&
    segmentMemCache.size > 0
  ) {
    const oldest = segmentMemCache.keys().next().value;
    if (oldest === undefined) break;
    const entry = segmentMemCache.get(oldest);
    if (entry) segmentCacheBytes -= entry.buffer.length;
    segmentMemCache.delete(oldest);
  }
}

function getCachedSegment(url: string): CachedSegment | null {
  const hit = segmentMemCache.get(url);
  if (!hit) return null;
  if (hit.expires < Date.now()) {
    segmentCacheBytes -= hit.buffer.length;
    segmentMemCache.delete(url);
    return null;
  }
  // refresh LRU position
  segmentMemCache.delete(url);
  segmentMemCache.set(url, hit);
  return hit;
}

function parsePlaylistSegments(text: string, baseUrl: string): string[] {
  const out: string[] = [];
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    try {
      out.push(new URL(t, baseUrl).toString());
    } catch {
      /* skip malformed line */
    }
  }
  return out;
}

async function prefetchSegment(
  url: string,
  headers: Record<string, string>,
  log: any,
): Promise<void> {
  if (getCachedSegment(url)) return;
  if (segmentInflight.has(url) || prefetchActive.has(url)) return;
  prefetchActive.add(url);
  try {
    // Go through the per-host gate like real requests do: unbounded background
    // prefetch would otherwise exceed HOST_MAX_CONCURRENT and get the host to
    // throttle the viewer's real segment fetches.
    const releaseSlot = await acquirePrefetchSlot();
    let releaseHost: (() => void) | null = null;
    try {
      releaseHost = await acquireHostGate(
        new URL(url).hostname,
        CONNECTION_TIMEOUT_MS,
      );
      if (!releaseHost) return;
      const res = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(SEGMENT_TIMEOUT_MS),
      });
      if (!res.ok) return;
      const contentType = res.headers.get("content-type") || "video/mp2t";
      if (!isSafeMediaType(contentType, new URL(url))) return;
      const buf = await readBodyBounded(res, SEGMENT_MAX_BYTES);
      cacheSegment(url, buf, contentType);
    } finally {
      releaseHost?.();
      releaseSlot();
    }
  } catch (err) {
    log?.debug?.({ err, url }, "segment prefetch failed (best effort)");
  } finally {
    prefetchActive.delete(url);
  }
}

/** Prefetch the first N segments of a freshly served playlist. */
function prefetchPlaylistHead(
  text: string,
  playlistBase: string,
  headers: Record<string, string>,
  log: any,
): void {
  try {
    const urls = parsePlaylistSegments(text, playlistBase);
    if (!urls.length) return;
    const baseDir = playlistBase.slice(0, playlistBase.lastIndexOf("/") + 1);
    const index = new Map<string, number>();
    for (let i = 0; i < urls.length; i++) index.set(urls[i]!, i);
    playlistSegments.set(baseDir, {
      urls,
      index,
      expires: Date.now() + 30 * 60_000,
    });
    if (playlistSegments.size > 50) {
      // drop the oldest playlist entry
      const oldest = playlistSegments.keys().next().value;
      if (oldest !== undefined) playlistSegments.delete(oldest);
    }
    for (let i = 0; i < PREFETCH_ON_PLAYLIST && i < urls.length; i++) {
      void prefetchSegment(urls[i], headers, log);
    }
  } catch {
    /* best effort */
  }
}

/** After serving segment i of a known playlist, prefetch i+1..i+3. */
function scheduleSegmentReadAhead(
  segmentUrl: string,
  headers: Record<string, string>,
  log: any,
): void {
  try {
    for (const [baseDir, entry] of playlistSegments) {
      if (entry.expires < Date.now()) {
        playlistSegments.delete(baseDir);
        continue;
      }
      if (!segmentUrl.startsWith(baseDir)) continue;
      const idx = entry.index.get(segmentUrl);
      if (idx === undefined) continue;
      for (
        let i = idx + 1;
        i <= idx + PREFETCH_READAHEAD && i < entry.urls.length;
        i++
      ) {
        void prefetchSegment(entry.urls[i], headers, log);
      }
      return;
    }
  } catch {
    /* best effort */
  }
}

async function fetchSegmentOnce(
  urlStr: string,
  upstreamHeaders: Record<string, string>,
  log: any,
): Promise<CachedSegment | null> {
  const existing = segmentInflight.get(urlStr);
  if (existing) return existing;
  const job = (async () => {
    const release = await acquireHostGate(
      new URL(urlStr).hostname,
      CONNECTION_TIMEOUT_MS,
    );
    if (!release) return null;
    try {
      const response = await fetchWithRetry(
        urlStr,
        upstreamHeaders,
        log,
        SEGMENT_TIMEOUT_MS,
        Date.now() + SEGMENT_TIMEOUT_MS + 10_000,
      );
      if (!response || !response.ok) return null;
      const contentType =
        response.headers.get("content-type") || "video/mp2t";
      if (!isSafeMediaType(contentType, new URL(urlStr))) return null;
      const buffer = await readBodyBounded(response, SEGMENT_MAX_BYTES);
      const seg: CachedSegment = {
        buffer,
        contentType,
        expires: Date.now() + SEGMENT_MEM_TTL_MS,
      };
      cacheSegment(urlStr, buffer, contentType);
      return seg;
    } catch {
      return null;
    } finally {
      release();
    }
  })();
  segmentInflight.set(urlStr, job);
  try {
    return await job;
  } finally {
    segmentInflight.delete(urlStr);
  }
}

// ─── In-memory single-flight + success cache (images only) ──────────────────
// The grid card AND the background catalog warmer routinely request the same
// first-screen thumbnails at the same moment. Without de-duplication each opens
// its own upstream fetch and they compete for the per-host gate slots, which is
// exactly what serializes the first screen. Here concurrent requests for one
// URL share a single upstream fetch, and the result is held briefly so repeat
// views (and the warmer + card pair) are served straight from memory.
interface CachedImage {
  buffer: Buffer;
  contentType: string;
  status: number;
}

const IMAGE_MEM_CACHE_TTL_MS = 5 * 60_000;
const IMAGE_MEM_CACHE_MAX = 500;
const imageMemCache = new Map<string, CachedImage & { expires: number }>();
const imageInflight = new Map<string, Promise<CachedImage | null>>();

function cacheImageInMemory(url: string, img: CachedImage): void {
  imageMemCache.set(url, {
    ...img,
    expires: Date.now() + IMAGE_MEM_CACHE_TTL_MS,
  });
  if (imageMemCache.size > IMAGE_MEM_CACHE_MAX) {
    // Evict the oldest entry (Map preserves insertion order).
    const oldest = imageMemCache.keys().next().value;
    if (oldest !== undefined) imageMemCache.delete(oldest);
  }
}

async function fetchImageOnce(
  urlStr: string,
  upstreamHeaders: Record<string, string>,
  log: any,
): Promise<CachedImage | null> {
  const deadline = Date.now() + IMAGE_BUDGET_MS;
  const release = await acquireHostGate(
    new URL(urlStr).hostname,
    deadline - Date.now(),
  );
  if (!release) {
    log?.warn?.({ url: urlStr }, "Media proxy image host gate timeout");
    return null;
  }
  try {
    const response = await fetchWithRetry(
      urlStr,
      upstreamHeaders,
      log,
      IMAGE_TIMEOUT_MS,
      deadline,
    );
    if (!response || !response.ok) {
      // Transient upstream statuses (429 / 5xx that survived retries) are NOT
      // durable failures — don't mark them so the same URL can succeed shortly
      // after. Return null → the caller 404s and the frontend's mirror chain
      // tries another host. Genuine permanent 4xx still throw (durable cache).
      if (response && isTransientStatus(response.status)) return null;
      throw new Error(
        response ? `upstream ${response.status}` : "upstream fetch failed",
      );
    }
    let contentType = response.headers.get("content-type") || "image/jpeg";
    const parsedHost = new URL(urlStr).hostname.toLowerCase();
    // Refuse anything that could render as a document at our origin, and bound
    // the buffered size so an attacker-chosen URL can't exhaust function memory.
    if (!isSafeMediaType(contentType, new URL(urlStr))) {
      throw new Error(`unsafe upstream content type: ${contentType}`);
    }
    let buffer = await readBodyBounded(response, MAX_IMAGE_BYTES);
    if (
      parsedHost === "biacea.cn" ||
      parsedHost.endsWith(".biacea.cn") ||
      parsedHost === "vojggi.cn" ||
      parsedHost.endsWith(".vojggi.cn") ||
      parsedHost === "adjykj.com" ||
      parsedHost.endsWith(".adjykj.com") ||
      (contentType || "").toLowerCase().includes("octet-stream")
    ) {
      try {
        const key = Buffer.from("f5d965df75336270", "utf8");
        const iv = Buffer.from("97b60394abc2fbe1", "utf8");
        const decipher = createDecipheriv("aes-128-cbc", key, iv);
        const plain = Buffer.concat([decipher.update(buffer), decipher.final()]);
        if (
          plain.length >= 12 &&
          plain.subarray(0, 4).toString("ascii") === "RIFF" &&
          plain.subarray(8, 12).toString("ascii") === "WEBP"
        ) {
          buffer = plain;
          contentType = "image/webp";
        } else if (
          plain.length >= 4 &&
          plain[0] === 0x89 &&
          plain[1] === 0x50 &&
          plain[2] === 0x4e &&
          plain[3] === 0x47
        ) {
          buffer = plain;
          contentType = "image/png";
        } else if (plain.length >= 2 && plain[0] === 0xff && plain[1] === 0xd8) {
          buffer = plain;
          contentType = "image/jpeg";
        }
      } catch {
        // Leave original buffer if already plaintext or malformed
      }
    }
    const img: CachedImage = { buffer, contentType, status: response.status };
    cacheImageInMemory(urlStr, img);
    // Shared tier: another instance (or this one, after a CDN miss) can now
    // serve the same thumbnail from Redis instead of re-fetching upstream.
    setImageInRedis(urlStr, img);
    return img;
  } finally {
    release();
  }
}

/**
 * Returns the buffered image (`CachedImage`) for `urlStr`, or null when the
 * upstream fetch failed or ran out of budget. Concurrent requests for the same
 * URL share one upstream fetch (single-flight); recent successes are served
 * from memory.
 */
async function getImage(
  urlStr: string,
  upstreamHeaders: Record<string, string>,
  log: any,
): Promise<CachedImage | null> {
  const cached = imageMemCache.get(urlStr);
  if (cached && cached.expires > Date.now()) {
    return cached;
  }

  // Shared tier (another instance already fetched / transformed this URL).
  // Fail-open: any Redis hiccup just falls through to a fresh upstream fetch.
  try {
    const shared = await getImageFromRedis(urlStr);
    if (shared) {
      cacheImageInMemory(urlStr, shared);
      return shared;
    }
  } catch (err) {
    log?.warn?.({ err, url: urlStr }, "Media proxy Redis image read failed");
  }

  let inflight = imageInflight.get(urlStr);
  if (!inflight) {
    inflight = fetchImageOnce(urlStr, upstreamHeaders, log).finally(() => {
      imageInflight.delete(urlStr);
    });
    imageInflight.set(urlStr, inflight);
  }
  return inflight;
}

// ─── Server-side image transform (resize / modern format) ─────────────────
// The adaptive-quality tiers (400/800/1200px) tell us how big a thumbnail the
// browser actually needs, but until now the proxy served the FULL-resolution
// upstream file regardless — on a slow connection that single full-size JPEG
// is the dominant factor in grid first-paint time. Here the response is
// optionally resized (and converted to webp, ~half the bytes again) right
// before it leaves the server. Transformed variants are cached in memory like
// the full-size images, and the response is marked immutable so the Vercel
// edge caches each `url | width | format` combination separately.

const TRANSFORM_CACHE_TTL_MS = 30 * 60_000;
const TRANSFORM_CACHE_MAX = 300;

interface TransformedImage {
  buffer: Buffer;
  contentType: string;
}

const transformMemCache = new Map<
  string,
  TransformedImage & { expires: number }
>();
const transformInflight = new Map<string, Promise<TransformedImage>>();

function transformCacheKey(
  url: string,
  width: number,
  fmt: string | null,
): string {
  return `${url}|${fmt ?? ""}|${width}`;
}

function cacheTransform(key: string, img: TransformedImage): void {
  transformMemCache.set(key, {
    ...img,
    expires: Date.now() + TRANSFORM_CACHE_TTL_MS,
  });
  if (transformMemCache.size > TRANSFORM_CACHE_MAX) {
    const oldest = transformMemCache.keys().next().value;
    if (oldest !== undefined) transformMemCache.delete(oldest);
  }
  setTransformInRedis(key, img);
}

/**
 * Resize `buffer` to `width` (never upscales) and optionally convert to webp.
 * Falls back to the original bytes on ANY failure so a transform problem can
 * never take thumbnails offline — it just serves full size as before.
 */
async function transformImage(
  buffer: Buffer,
  contentType: string,
  width: number,
  fmt: string | null,
  log: any,
): Promise<TransformedImage> {
  // Only static raster formats — never GIF (animated) or passthrough payloads.
  const isRaster =
    contentType.startsWith("image/") && !contentType.includes("gif");
  if (!isRaster) return { buffer, contentType };
  try {
    // sharp is a native module kept OUTSIDE the esbuild bundle. If it ever
    // isn't available on the runtime (missing platform binary, stripped
    // node_modules, ...) we degrade to passthrough instead of erroring.
    const { default: sharp } = await import("sharp");
    const pipeline = sharp(buffer, { failOn: "none" }).rotate().resize({
      width,
      withoutEnlargement: true,
    });
    if (fmt === "webp") {
      const out = await pipeline
        .webp({ quality: 78, effort: 2 })
        .toBuffer({ resolveWithObject: true });
      return { buffer: out.data, contentType: "image/webp" };
    }
    const out = await pipeline.toBuffer({ resolveWithObject: true });
    return { buffer: out.data, contentType: `image/${out.info.format}` };
  } catch (err) {
    log?.warn?.({ err }, "Media proxy transform failed; serving original");
    return { buffer, contentType };
  }
}

/** Single-flight + cached server-side resize of an already-fetched image. */
async function getTransformedImage(
  urlStr: string,
  img: CachedImage,
  width: number,
  fmt: string | null,
  log: any,
): Promise<TransformedImage> {
  const key = transformCacheKey(urlStr, width, fmt);
  const cached = transformMemCache.get(key);
  if (cached && cached.expires > Date.now()) return cached;

  // Shared tier: a resized/webp variant fetched by another instance.
  try {
    const shared = await getTransformFromRedis(key);
    if (shared) {
      transformMemCache.set(key, {
        ...shared,
        expires: Date.now() + TRANSFORM_CACHE_TTL_MS,
      });
      return shared;
    }
  } catch (err) {
    log?.warn?.({ err, key }, "Media proxy Redis transform read failed");
  }

  let inflight = transformInflight.get(key);
  if (!inflight) {
    inflight = transformImage(img.buffer, img.contentType, width, fmt, log)
      .then((result) => {
        cacheTransform(key, result);
        return result;
      })
      .finally(() => transformInflight.delete(key));
    transformInflight.set(key, inflight);
  }
  return inflight;
}

// ─── Failure cache ────────────────────────────────────────────────

/**
 * Small placeholder SVG that we return as a graceful fallback when upstream
 * media cannot be fetched. The browser renders this as a valid image so no
 * 502 error is logged to the console. The SVG uses currentColor so it
 * adapts to the document theme.
 */
// ─── Failure cache ────────────────────────────────────────────────
// Cache upstream failures per URL so we don't hammer unreachable hosts
// on every page load. TTL is 10 minutes. Backed by memory + shared Redis so a
// cold serverless instance doesn't immediately re-attack a host everyone else
// already learned is down.
const FAILURE_CACHE_TTL_MS = 10 * 60 * 1000;
const FAILURE_CACHE_MAX_SIZE = 500;
const failureCache = new Map<string, number>();

async function isCachedFailure(url: string): Promise<boolean> {
  const cached = failureCache.get(url);
  if (cached) {
    if (Date.now() - cached > FAILURE_CACHE_TTL_MS) {
      failureCache.delete(url);
    } else {
      return true;
    }
  }
  try {
    if (await isFailureInRedis(url)) {
      failureCache.set(url, Date.now());
      return true;
    }
  } catch {
    // Redis hiccup — fall through, a real fetch attempt is harmless.
  }
  return false;
}

function markCachedFailure(url: string): void {
  // Evict oldest entry if cache is full
  if (failureCache.size >= FAILURE_CACHE_MAX_SIZE) {
    const oldestKey = failureCache.keys().next().value;
    if (oldestKey !== undefined) failureCache.delete(oldestKey);
  }
  failureCache.set(url, Date.now());
  markFailureInRedis(url);
}

// ─── Media type allowlist ───────────────────────────────────────────────
// The proxy only ever feeds <img>/<video> elements, so its responses must
// never be renderable documents (HTML / SVG / JS — all script-capable) at the
// trusted chuglii.in origin. Without this, a crafted URL like
//   https://chuglii.in/api/media?url=https://attacker/x.html
// makes the deployed app serve attacker HTML same-origin, which can read the
// Supabase/API credentials out of localStorage. Whitelist media types only,
// with an extension fallback for hosts that omit Content-Type.
const SAFE_MEDIA_RE =
  /^(image\/(?!svg)[a-z0-9.+-]+|video\/[a-z0-9.+-]+|audio\/[a-z0-9.+-]+|application\/x-mpegurl|application\/vnd\.apple\.mpegurl|application\/mpegurl|application\/octet-stream|binary\/octet-stream)$/i;
const MEDIA_EXT_RE =
  /\.(jpe?g|jxl|png|webp|gif|avif|apng|mp4|webm|mov|m4v|m3u8|ogg|ogv|oga|mp3|aac|wav|opus)$/i;

function isSafeMediaType(
  contentType: string | null | undefined,
  url: URL,
): boolean {
  if (contentType && typeof contentType === "string") {
    const ct = contentType.split(";")[0]!.trim();
    if (ct && ct !== "*/*" && ct !== "application/stream") {
      if (SAFE_MEDIA_RE.test(ct)) return true;
      // Some CDNs serve HLS playlists as text/plain (verified on the sstp
      // stream CDN). Allow it only when the URL is unambiguously a playlist —
      // the playlist path rewrites and re-serves it, never renders it.
      if (/^text\/plain$/i.test(ct) && /\.m3u8(\?|$)/i.test(url.pathname)) {
        return true;
      }
      return false;
    }
  }
  return MEDIA_EXT_RE.test(url.pathname);
}

/** Whole-body (image) buffering cap — thumbnails are small; refuse huge bodies. */
const MAX_IMAGE_BYTES = 40 * 1024 * 1024;

async function readBodyBounded(
  response: Response,
  maxBytes: number,
): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      reader.cancel().catch(() => {});
      throw new Error(`upstream body exceeds ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total);
}

const router = Router();

// ─── Custom DNS Resolver ──────────────────────────────────────────
// Try multiple public DNS servers as fallback when the system DNS fails
// to resolve a hostname. This helps with hosts that may be blocked by
// certain ISPs or DNS providers.

const DNS_SERVERS = ["8.8.8.8", "1.1.1.1", "9.9.9.9", "208.67.222.222"];
const customResolver = new Resolver();
customResolver.setServers(DNS_SERVERS);

/**
 * Try to resolve a hostname using the custom DNS resolver.
 * Tries IPv4 first, then falls back to IPv6.
 * Returns the IP address or null if resolution fails.
 */
const dnsCache = new Map<string, { ip: string; expires: number }>();
const DNS_CACHE_TTL_MS = 5 * 60_000;

async function resolveHostname(hostname: string): Promise<string | null> {
  const cached = dnsCache.get(hostname);
  if (cached && cached.expires > Date.now()) return cached.ip;

  // Shared tier: another instance already resolved this host through its (more
  // reliable) resolver set.
  const shared = await getDnsFromRedis(hostname).catch(() => null);
  if (shared) {
    dnsCache.set(hostname, {
      ip: shared,
      expires: Date.now() + DNS_CACHE_TTL_MS,
    });
    return shared;
  }

  let ip: string | null = null;
  // Try IPv4 first
  try {
    const addresses = await customResolver.resolve4(hostname);
    if (addresses?.[0]) ip = addresses[0];
  } catch {
    // fall through to IPv6
  }
  // Try IPv6 as fallback
  if (!ip) {
    try {
      const addresses = await customResolver.resolve6(hostname);
      ip = addresses?.[0] ?? null;
    } catch {
      ip = null;
    }
  }

  if (ip) {
    dnsCache.set(hostname, { ip, expires: Date.now() + DNS_CACHE_TTL_MS });
    setDnsInRedis(hostname, ip);
  }
  return ip;
}

// ─── SSRF guard ──────────────────────────────────────────────────
// We proxy arbitrary hosts now, so reject any address that resolves to a
// private / loopback / link-local / reserved range. This prevents the
// deployed server from being used to reach internal network resources.

function ipv4ToInt(ip: string): number {
  return (
    ip.split(".").reduce((acc, octet) => (acc << 8) + Number(octet), 0) >>> 0
  );
}

export function isPrivateIpv4(ip: string): boolean {
  const n = ipv4ToInt(ip);
  const inRange = (start: string, count: number): boolean => {
    const s = ipv4ToInt(start);
    return n >= s && n < s + count;
  };
  return (
    inRange("0.0.0.0", 0x01000000) || // 0.0.0.0/8 "this network"
    inRange("10.0.0.0", 0x01000000) || // 10.0.0.0/8 private
    inRange("100.64.0.0", 0x00400000) || // 100.64.0.0/10 CGNAT
    inRange("127.0.0.0", 0x01000000) || // 127.0.0.0/8 loopback
    inRange("169.254.0.0", 0x00010000) || // 169.254.0.0/16 link-local (metadata)
    inRange("172.16.0.0", 0x00100000) || // 172.16.0.0/12 private
    inRange("192.168.0.0", 0x00010000) || // 192.168.0.0/16 private
    inRange("192.0.0.0", 0x00000100) || // 192.0.0.0/24 IETF assignments
    inRange("192.0.2.0", 0x00000100) || // 192.0.2.0/24 TEST-NET-1
    inRange("198.18.0.0", 0x00020000) || // 198.18.0.0/15 benchmarking
    inRange("198.51.100.0", 0x00000100) || // 198.51.100.0/24 TEST-NET-2
    inRange("203.0.113.0", 0x00000100) || // 203.0.113.0/24 TEST-NET-3
    inRange("224.0.0.0", 0x10000000) || // 224.0.0.0/4 multicast
    inRange("240.0.0.0", 0x10000000) || // 240.0.0.0/4 reserved
    inRange("255.255.255.255", 0x00000001) // broadcast
  );
}

export function ipv6ToBigInt(ip: string): bigint {
  // Normalize IPv4-mapped addresses like ::ffff:192.168.0.1 to two 16-bit hex groups
  if (ip.includes(".")) {
    const v4 = ip.split(":").pop() ?? "";
    const [a, b, c, d] = v4.split(".").map(Number);
    const hex = (((a << 24) + (b << 16) + (c << 8) + d) >>> 0)
      .toString(16)
      .padStart(8, "0");
    ip =
      ip.slice(0, ip.lastIndexOf(":") + 1) +
      `${hex.slice(0, 4)}:${hex.slice(4)}`;
  }

  let groups: string[];
  const doubleColon = ip.indexOf("::");
  if (doubleColon !== -1) {
    const left = ip.slice(0, doubleColon).split(":").filter(Boolean);
    const right = ip
      .slice(doubleColon + 2)
      .split(":")
      .filter(Boolean);
    const missing = 8 - left.length - right.length;
    groups = [...left, ...Array(missing).fill("0"), ...right];
  } else {
    groups = ip.split(":");
  }

  let result = 0n;
  for (const group of groups) {
    result = (result << 16n) + BigInt(parseInt(group || "0", 16));
  }
  return result;
}

export function isPrivateIpv6(ip: string): boolean {
  const value = ipv6ToBigInt(ip);
  const inRange = (start: bigint, count: bigint): boolean =>
    value >= start && value < start + count;
  return (
    inRange(0n, 1n) || // ::/128 unspecified
    inRange(1n, 1n) || // ::1/128 loopback
    inRange(0xffffn << 32n, 1n << 32n) || // ::ffff:0:0/96 IPv4-mapped (block all)
    inRange(0x64ff9bn << 96n, 1n << 32n) || // 64:ff9b::/96 IPv4/IPv6 translation
    inRange(0x0100n << 112n, 1n << 64n) || // 0100::/64 discard prefix
    inRange(0x20010db8n << 96n, 1n << 96n) || // 2001:db8::/32 documentation
    inRange(0xfc00n << 112n, 1n << 121n) || // fc00::/7 ULA
    inRange(0xfe80n << 112n, 1n << 118n) || // fe80::/10 link-local
    inRange(0xff00n << 112n, 1n << 120n) // ff00::/8 multicast
  );
}

export function isPrivateIp(ip: string): boolean {
  const kind = net.isIP(ip);
  if (kind === 4) return isPrivateIpv4(ip);
  if (kind === 6) return isPrivateIpv6(ip);
  return true; // not a valid IP — treat as blocked
}

/**
 * Convert a Node.js http.IncomingMessage to a web Response object.
 * This lets the existing streamResponse function work with both
 * `fetch()` responses and `https.get()` responses.
 */
function incomingToResponse(msg: http.IncomingMessage): Response {
  const headers = new Headers();
  for (const [key, value] of Object.entries(msg.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const v of value) headers.append(key, v);
    } else {
      headers.set(key, value);
    }
  }

  const status = msg.statusCode ?? 502;
  const body =
    status === 204 || status === 304
      ? null
      : (Readable.toWeb(msg) as ReadableStream<Uint8Array>);

  return new Response(body, {
    status,
    statusText: msg.statusMessage ?? "",
    headers,
  });
}

/**
 * Fetch a URL with SSRF protection.
 * Tries custom DNS + direct connect first, then falls back to system fetch
 * with system DNS lookup + IP check. This ensures maximum compatibility
 * with CDNs that do geo-IP or edge selection.
 */
async function fetchWithTimeout(
  urlStr: string,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<Response> {
  const parsedUrl = new URL(urlStr);
  // Re-vetted on every hop (initial fetch AND each redirect target): only
  // http(s) is ever proxied. Redirects to other schemes (file://, gopher://,
  // …) would otherwise be handed to `http.request` with a bogus host/port.
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error(`Protocol not allowed: ${parsedUrl.protocol}`);
  }
  const protocol = parsedUrl.protocol === "https:" ? https : http;

  // ---- Attempt 1: Custom DNS resolver + direct IP connect ----
  let resolvedIp = await resolveHostname(parsedUrl.hostname);
  let family = 4;

  if (resolvedIp) {
    if (isPrivateIp(resolvedIp)) {
      throw new Error(`Blocked: private/reserved IP (${resolvedIp})`);
    }

    try {
      return await directConnect(
        protocol,
        parsedUrl,
        headers,
        resolvedIp,
        family,
        timeoutMs,
      );
    } catch (err) {
      // Network-level failure (timeout, connection refused, TLS error, etc.)
      // Fall through to Attempt 2. HTTP errors (4xx/5xx) are not thrown here
      // because directConnect resolves the promise with the Response.
      if (!(err instanceof Error)) throw err;
      const msg = err.message.toLowerCase();
      const isNetworkErr =
        msg.includes("timeout") ||
        msg.includes("econn") ||
        msg.includes("enetunreach") ||
        msg.includes("eai_again") ||
        msg.includes("certificate") ||
        msg.includes("tlsv1");
      if (!isNetworkErr) throw err;
      // fall through
    }
  }

  // ---- Attempt 2: System DNS lookup + IP check, then regular fetch ----
  try {
    const result = await systemLookup(parsedUrl.hostname);
    const systemIp = result.address;
    const systemFamily = result.family ?? 4;

    if (isPrivateIp(systemIp)) {
      throw new Error(`Blocked: private/reserved IP (${systemIp})`);
    }

    // Use fetch() with the system-resolved IP via a custom lookup.
    // We can't easily inject a custom lookup into fetch(), so we use
    // the directConnect method which gives us full control.
    return await directConnect(
      protocol,
      parsedUrl,
      headers,
      systemIp,
      systemFamily,
      timeoutMs,
    );
  } catch {
    throw new Error("DNS resolution failed or blocked");
  }
}

/**
 * Low-level HTTP(S) request to a pre-resolved IP with Host header + SNI.
 */
function directConnect(
  protocol: typeof http | typeof https,
  parsedUrl: URL,
  headers: Record<string, string>,
  resolvedIp: string,
  family: number,
  timeoutMs: number,
): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const options: https.RequestOptions = {
      hostname: resolvedIp,
      port: parsedUrl.port || (protocol === https ? 443 : 80),
      path: parsedUrl.pathname + parsedUrl.search,
      method: "GET",
      headers: {
        ...headers,
        Host: parsedUrl.hostname,
      },
      servername: parsedUrl.hostname,
      agent: protocol === https ? UPSTREAM_AGENT_HTTPS : UPSTREAM_AGENT_HTTP,
      lookup: (
        _host: string,
        _opts: any,
        cb: (err: Error | null, ip: string, fam: number) => void,
      ) => {
        cb(null, resolvedIp, family);
      },
      timeout: timeoutMs,
    };

    const req = protocol.request(options, (res: http.IncomingMessage) => {
      resolve(incomingToResponse(res));
    });

    req.on("error", (err: Error) => {
      reject(err);
    });

    req.on("timeout", () => {
      req.destroy();
      reject(new Error("Timeout"));
    });

    req.end();
  });
}

/** True for statuses the upstream will likely recover from in seconds. These
 * must never be persisted to the durable failure cache — a 10-minute block
 * would serve 404s long after the host clears a rate-limit window. */
function isTransientStatus(status: number): boolean {
  return (
    status === 429 ||
    status === 408 ||
    status === 425 ||
    (status >= 500 && status < 600)
  );
}

/**
 * Parse a Retry-After header (delta-seconds or HTTP-date) into milliseconds.
 * Returns null when absent or unparseable so callers fall back to their own
 * backoff schedule.
 */
function parseRetryAfter(value: string | null | undefined): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const date = Date.parse(trimmed);
  if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
  return null;
}

/**
 * Fetch the upstream URL with retries and exponential backoff with jitter.
 * `deadlineMs` (absolute ms) caps the TOTAL time spent across all attempts,
 * including backoff sleeps — so an invocation can never hold the origin
 * connection open past the platform/CDN response window (which resets the
 * connection and surfaces as a 520). Returns the Response on success, or null
 * if all retries were exhausted or the deadline elapsed.
 */
async function fetchWithRetry(
  url: string,
  headers: Record<string, string>,
  log: any,
  timeoutMs: number = CONNECTION_TIMEOUT_MS,
  deadlineMs?: number,
): Promise<Response | null> {
  // Check failure cache before attempting
  if (await isCachedFailure(url)) {
    log.warn({ url }, "Media proxy skipping cached failure");
    return null;
  }

  for (let attempt = 1; attempt <= 1 + MAX_RETRIES; attempt++) {
    const isFirst = attempt === 1;
    const remaining =
      deadlineMs === undefined
        ? Number.POSITIVE_INFINITY
        : deadlineMs - Date.now();
    if (remaining <= 0) break;
    const attemptTimeout = Math.min(timeoutMs * (isFirst ? 1 : 1.5), remaining);

    try {
      let response = await fetchWithTimeout(url, headers, attemptTimeout);

      // Follow redirects (3xx with Location header)
      let redirectCount = 0;
      while (
        redirectCount < MAX_REDIRECTS &&
        response.status >= 300 &&
        response.status < 400
      ) {
        const location = response.headers.get("location");
        if (!location) break;
        let redirectUrl: string;
        try {
          redirectUrl = new URL(location, url).toString();
        } catch {
          break;
        }
        // Follow with no referer for the redirect target
        const redirectHeaders = { ...headers };
        delete redirectHeaders["Referer"];
        response = await fetchWithTimeout(
          redirectUrl,
          redirectHeaders,
          attemptTimeout,
        );
        redirectCount++;
      }

      // Retry on 5xx — they may be transient
      if (
        response.status >= 500 &&
        response.status < 600 &&
        attempt <= MAX_RETRIES
      ) {
        const delay = Math.min(
          BASE_RETRY_DELAY_MS * Math.pow(2, attempt - 1) + Math.random() * 200,
          remaining,
        );
        log.warn(
          { url, status: response.status, attempt },
          "Media proxy upstream 5xx, retrying",
        );
        await new Promise((resolve) => setTimeout(resolve, delay));
        continue;
      }

      // Honor upstream rate limits (429) — pixhost in particular throttles
      // hotlinking clients. Respect Retry-After (delta-seconds or HTTP-date)
      // when present, bounded by our own deadline so a slow-cooldown host
      // never holds the invocation past the CDN response window.
      if (response.status === 429 && attempt <= MAX_RETRIES) {
        const retryAfterMs = parseRetryAfter(
          response.headers.get("retry-after"),
        );
        const delay = Math.min(
          retryAfterMs ??
            BASE_RETRY_DELAY_MS * Math.pow(2, attempt - 1) +
              Math.random() * 200,
          remaining,
        );
        log.warn(
          { url, attempt, retryAfterMs },
          "Media proxy upstream 429, honoring Retry-After",
        );
        await new Promise((resolve) => setTimeout(resolve, Math.max(0, delay)));
        continue;
      }

      // catbox throttles hotlinking clients by answering 200 with an empty
      // body (Content-Length: 0). Streaming that through would render a blank
      // image / silent video, so treat it as a retryable failure instead.
      if (
        response.status === 200 &&
        response.headers.get("content-length") === "0"
      ) {
        if (attempt <= MAX_RETRIES) {
          log.warn(
            { url, attempt },
            "Media proxy upstream empty 200, retrying",
          );
          const delay = Math.min(
            BASE_RETRY_DELAY_MS * Math.pow(2, attempt - 1) +
              Math.random() * 200,
            remaining,
          );
          await new Promise((resolve) => setTimeout(resolve, delay));
          continue;
        }
        markCachedFailure(url);
        return null;
      }

      // For any other status (including 4xx), return immediately — retry won't help
      return response;
    } catch (err: unknown) {
      const errorMessage = err instanceof Error ? err.message : String(err);

      if (attempt <= MAX_RETRIES) {
        const delay = Math.min(
          BASE_RETRY_DELAY_MS * Math.pow(2, attempt - 1) + Math.random() * 200,
          remaining,
        );
        log.warn(
          { url, attempt, err: errorMessage },
          "Media proxy fetch failed, retrying",
        );
        await new Promise((resolve) => setTimeout(resolve, delay));
        continue;
      }
    }
  }

  // Cache the failure so we don't retry the same URL for a while
  markCachedFailure(url);

  return null;
}

/**
 * Stream a successful Response body to the Express Response.
 */
function streamResponse(upstreamRes: Response, res: any, log: any): void {
  // Forward content-type from upstream
  const contentType = upstreamRes.headers.get("content-type");
  if (contentType) res.setHeader("Content-Type", contentType);
  // Our origin serves HTML — a proxied text/html or image/svg+xml response is
  // scriptable in the same origin, so a browser must not sniff the document
  // type. nosniff enforces Content-Type over any possible sniffing heuristic.
  res.setHeader("X-Content-Type-Options", "nosniff");

  // Forward range-related headers for partial content support
  const contentLength = upstreamRes.headers.get("content-length");
  if (contentLength) res.setHeader("Content-Length", contentLength);

  const contentRange = upstreamRes.headers.get("content-range");
  if (contentRange) res.setHeader("Content-Range", contentRange);

  const acceptRanges = upstreamRes.headers.get("accept-ranges");
  if (acceptRanges) res.setHeader("Accept-Ranges", acceptRanges);

  const isPartial = upstreamRes.status === 206 || !!contentRange;

  // Forward the correct status for partial content
  if (isPartial) {
    res.status(206);
  }

  if (isPartial) {
    // Video byte-range responses: never cache at the browser or CDN edge.
    // Recordings can be re-encoded under the same URL, and immutable range
    // caching breaks seeking/playhead. The service worker still handles
    // re-use of already-downloaded video independently of these headers.
    res.setHeader("Cache-Control", "no-store");
  } else {
    // Full images: cache aggressively — previews/sprite sheets are immutable
    // per URL. max-age caches in the browser; s-maxage + stale-while-revalidate
    // make Vercel's CDN hold the response at the edge, so once a pixhost asset
    // has been fetched it is served from the nearest edge POP in ~10ms instead
    // of re-invoking this function (and re-fetching the upstream) every time.
    // This is how Chaturbate-style media sites stay fast: origin hit once,
    // edge + browser + service worker cache everything after.
    res.setHeader(
      "Cache-Control",
      "public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400, immutable",
    );
  }

  // Stream the response body
  if (upstreamRes.body) {
    const reader = upstreamRes.body.getReader();
    const pump = async () => {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          res.end();
          return;
        }
        res.write(value);
      }
    };
    pump().catch((err: unknown) => {
      log.error({ err }, "Media proxy stream error");
      if (!res.headersSent) res.status(500).end();
    });
  } else {
    upstreamRes.text().then((text: string) => res.send(text));
  }
}

router.get("/media", async (req, res) => {
  const rawUrl = req.query.url as string | undefined;
  if (!rawUrl) {
    res.status(400).json({ error: "Missing 'url' query parameter" });
    return;
  }

  let urlStr: string;
  let parsedUrl: URL;
  try {
    urlStr = decodeURIComponent(rawUrl);
    parsedUrl = new URL(urlStr); // validate
    // Only proxy http(s) URLs
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      res.status(400).json({ error: "Only http(s) URLs are supported" });
      return;
    }
  } catch {
    res.status(400).json({ error: "Invalid URL" });
    return;
  }

  // Build upstream request headers — use a real browser UA to avoid being
  // blocked by CDNs / hotlinking protections.
  const upstreamHeaders: Record<string, string> = {
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    Accept: "*/*",
    "Accept-Language": "en-US,en;q=0.9",
  };

  // Hosts that reject third-party Referers or require their own origin as Referer
  const NO_REFERER_HOSTS = [
    "catbox.moe",
    "files.catbox.moe",
    "litter.catbox.moe",
    "files.litterbox.catbox.moe",
    "influencersgonewild.com",
    "influencersgonewild.net",
    "sheeshfans.com",
  ];
  const upstreamHostname = parsedUrl.hostname;
  if (
    !NO_REFERER_HOSTS.some(
      (h) => upstreamHostname === h || upstreamHostname.endsWith(`.${h}`),
    )
  ) {
    upstreamHeaders["Referer"] = "https://chuglii.in/";
  } else if (upstreamHostname.includes("influencersgonewild")) {
    upstreamHeaders["Referer"] = `${parsedUrl.origin}/`;
  }

  // Hosts that only serve bytes when the request carries THEIR referer.
  // content.zavastream.com (borntobefuck.com) answers 403 to any other
  // referer and to none at all — verified against the live CDN.
  const REFERER_OVERRIDES: Record<string, string> = {
    "content.zavastream.com": "https://borntobefuck.com/",
  };
  for (const [host, referer] of Object.entries(REFERER_OVERRIDES)) {
    if (upstreamHostname === host || upstreamHostname.endsWith(`.${host}`)) {
      upstreamHeaders["Referer"] = referer;
      break;
    }
  }

  const rangeHeader = req.headers["range"];
  if (rangeHeader) {
    upstreamHeaders["Range"] = rangeHeader;
  }

  const isVideoRequest = !!rangeHeader;

  // ── HLS segment / AES-key fast path ──────────────────────────────────────
  // Serve .ts/.key from the dedicated segment cache when possible and trigger
  // read-ahead prefetch so the player never waits on the slow origin. Must run
  // BEFORE the image path (segments would otherwise land in the 5-min
  // thumbnail cache and get evicted by grid churn).
  if (!isVideoRequest && isHlsSegmentUrl(parsedUrl)) {
    const hit = getCachedSegment(urlStr);
    if (hit) {
      res.setHeader("Content-Type", hit.contentType);
      res.setHeader("Content-Length", String(hit.buffer.length));
      res.setHeader("Cache-Control", "public, max-age=1800");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.status(200).end(hit.buffer);
      scheduleSegmentReadAhead(urlStr, upstreamHeaders, req.log);
      return;
    }
    const seg = await fetchSegmentOnce(urlStr, upstreamHeaders, req.log);
    if (seg) {
      res.setHeader("Content-Type", seg.contentType);
      res.setHeader("Content-Length", String(seg.buffer.length));
      res.setHeader("Cache-Control", "public, max-age=1800");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.status(200).end(seg.buffer);
      scheduleSegmentReadAhead(urlStr, upstreamHeaders, req.log);
      return;
    }
    // Fall through to the generic path on failure (it will retry upstream
    // through fetchWithRetry / getImage and produce the usual error handling).
  }

  // Optional server-side resize/format for IMAGE requests only. The frontend
  // sends the adaptive tier width (400/800/1200) so thumbnails download as a
  // few tens of KB instead of full-res; `fmt=webp` converts for ~half the
  // bytes again. Malformed values are silently ignored (passthrough) so an
  // old/stale URL can never take thumbnails offline.
  const rawWidth = isVideoRequest ? undefined : req.query.w;
  const width =
    typeof rawWidth === "string" &&
    /^\d{2,4}$/.test(rawWidth) &&
    !rawWidth.startsWith("0")
      ? Math.min(2000, Math.max(200, parseInt(rawWidth, 10)))
      : null;
  const rawFmt = isVideoRequest ? undefined : req.query.fmt;
  const fmt = typeof rawFmt === "string" && rawFmt === "webp" ? "webp" : null;

  // Video / Range requests are the player itself — stream straight through,
  // never gated or de-duplicated (playback must start immediately). Images go
  // through getImage(), which coalesces concurrent requests and serves recent
  // successes from the in-memory cache so the first screen paints fast. The
  // per-host upstream gate is released inside getImage().
  try {
    let response: Response | null;
    if (isVideoRequest) {
      response = await fetchWithRetry(
        urlStr,
        upstreamHeaders,
        req.log,
        CONNECTION_TIMEOUT_MS,
        Date.now() + VIDEO_BUDGET_MS,
      );
    } else {
      const img = await getImage(urlStr, upstreamHeaders, req.log);
      if (!img) {
        req.log.warn({ url: urlStr }, "Media proxy image unavailable");
        res.status(404).end();
        return;
      }
      if (width !== null || fmt !== null) {
        // Resized / converted variant — cached separately so every width and
        // format is single-flight and the edge caches each one independently.
        const variant = await getTransformedImage(
          urlStr,
          img,
          width ?? 2000,
          fmt,
          req.log,
        );
        response = new Response(variant.buffer, {
          status: img.status,
          headers: {
            "Content-Type": variant.contentType,
            "Content-Length": String(variant.buffer.length),
          },
        });
      } else {
        response = new Response(img.buffer, {
          status: img.status,
          headers: {
            "Content-Type": img.contentType,
            "Content-Length": String(img.buffer.length),
          },
        });
      }
    }

    if (!response) {
      if (isVideoRequest) {
        // For video/Range requests, don't return fallback SVG —
        // let the browser handle the error (e.g., show broken video icon).
        res.status(502).end();
        return;
      }
      // Images: return 404 so the browser fires an onerror event and the
      // frontend mirror-fallback chain can try the next host. A 200+SVG would
      // render the placeholder as a valid image, bypassing fallback logic.
      req.log.warn({ url: urlStr }, "Media proxy upstream failed");
      res.status(404).end();
      return;
    }

    // Central media-type gate: whatever we got back (final redirect hop
    // included), it must be a renderable-but-not-scriptable media type. HTML,
    // SVG, JSON, JS etc. are refused — never streamed from our origin.
    if (!isSafeMediaType(response.headers.get("content-type"), parsedUrl)) {
      req.log.warn(
        { url: urlStr, contentType: response.headers.get("content-type") },
        "Media proxy refused non-media upstream content",
      );
      markCachedFailure(urlStr);
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.status(415).end();
      return;
    }

    if (!response.ok && response.status !== 206) {
      if (isVideoRequest) {
        // Forward the upstream status (browsers use it to drive the <video>
        // fallback) but never the body or content-type — upstream error pages
        // (often text/html) must not be served from our origin either.
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.status(response.status).end();
        return;
      }
      // Images: return 404 so the frontend can try the next mirror fallback.
      const body = await response.text().catch(() => "");
      req.log.warn(
        { url: urlStr, status: response.status, body: body.slice(0, 200) },
        "Media proxy upstream error",
      );
      // Transient statuses (rate limits / server hiccups) must not poison the
      // durable failure cache — the upstream may recover within seconds.
      if (!isTransientStatus(response.status)) markCachedFailure(urlStr);
      res.status(404).end();
      return;
    }

    // HLS playlists from referer-locked CDNs carry RELATIVE variant/segment
    // URIs (`720p/video.m3u8`, `seg_00000.ts`). Streamed verbatim the browser
    // would resolve those against OUR origin and 404, so every URI is rewritten
    // back through this proxy.
    const upstreamType = (response.headers.get("content-type") || "").toLowerCase();
    const looksLikePlaylist =
      upstreamType.includes("mpegurl") || /\.m3u8(\?|$)/i.test(parsedUrl.pathname);
    if (response.ok && looksLikePlaylist) {
      const playlist = await response.text();
      const playlistBase = response.url || urlStr;
      // Remember segment order and warm the head of the stream so playback
      // starts from RAM instead of the slow origin.
      prefetchPlaylistHead(playlist, playlistBase, upstreamHeaders, req.log);
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
      res.setHeader("Cache-Control", "public, max-age=30");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
      res.status(200).send(rewritePlaylistUris(playlist, playlistBase));
      return;
    }

    streamResponse(response, res, req.log);
  } catch (err: unknown) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    const upstreamStatus = /^upstream (\d{3})$/.exec(errorMessage);
    const statusCode = upstreamStatus ? Number(upstreamStatus[1]) : null;
    const permanentImageFailure =
      !isVideoRequest &&
      statusCode !== null &&
      statusCode >= 400 &&
      statusCode < 500 &&
      !isTransientStatus(statusCode);

    if (!res.headersSent && permanentImageFailure) {
      // A permanently missing/forbidden thumbnail is an expected mirror-chain
      // miss, not a proxy gateway failure. Return 404 so the client advances to
      // the next image mirror, and negative-cache it to avoid repeated fetches.
      markCachedFailure(urlStr);
      req.log.warn(
        { url: urlStr, status: statusCode },
        "Media proxy upstream image unavailable; allowing mirror fallback",
      );
      res.status(404).end();
      return;
    }

    req.log.error({ err, url: urlStr }, "Media proxy fetch error");
    if (!res.headersSent) {
      markCachedFailure(urlStr);
      res.status(502).end();
    }
  } finally {
    // Per-host gate slots are released inside getImage() / fetchWithRetry paths.
  }
});

export default router;
