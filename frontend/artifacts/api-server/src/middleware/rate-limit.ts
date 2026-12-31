import { createHash } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { getRedis, isRedisConnected } from "../lib/redis.js";
import { logger } from "../lib/logger.js";

/**
 * rate-limit.ts — Redis-backed fixed-window rate limiting with in-memory
 * fallback.
 *
 * Two layers of protection for the origin:
 *   - Global: every /api request is limited per client IP, with a stricter
 *     budget for writes (POST/PUT/DELETE) than reads.
 *   - Keyed: individual routes (search) can apply a tighter bucket.
 *
 * Design notes:
 *   - Fixed window (INCR + EXPIRE) — two Redis ops per request, atomic, good
 *     enough for abuse protection. Not a strict sliding window; acceptable.
 *   - Fail OPEN: if Redis errors, requests pass through (rate limiting must
 *     never take the API down). The in-memory fallback still applies.
 *   - Serverless-safe: one pipeline per request, no subscriptions.
 */

// ─── Configuration ────────────────────────────────────────────────

const ENABLED = (process.env.RATE_LIMIT_ENABLED ?? "true") !== "false";
const WINDOW_SECONDS = Number.parseInt(process.env.RATE_LIMIT_WINDOW ?? "", 10) || 60;

// Short burst window layered on top of the per-minute budget. A fixed 60s
// window alone lets a scraper fire its entire minute quota in one second and
// pass. The burst window catches that pattern with a much smaller per-window
// allowance, while a human browsing (even with prefetch) stays well under it.
// Sent it off separately so transient search/read bursts on legit pages never
// trip it; the defaults are deliberately generous.
const BURST_WINDOW_SECONDS =
  Number.parseInt(process.env.RATE_LIMIT_BURST_WINDOW ?? "", 10) || 5;

const LIMITS = {
  read: Number.parseInt(process.env.RATE_LIMIT_READ ?? "", 10) || 300, // per IP/min
  write: Number.parseInt(process.env.RATE_LIMIT_WRITE ?? "", 10) || 60, // per IP/min
  search: Number.parseInt(process.env.RATE_LIMIT_SEARCH ?? "", 10) || 45, // per IP/min
  user: Number.parseInt(process.env.RATE_LIMIT_USER ?? "", 10) || 600, // per auth token/min
};

const BURST_LIMITS = {
  read: Number.parseInt(process.env.RATE_LIMIT_BURST_READ ?? "", 10) || 60, // per IP/5s
  write: Number.parseInt(process.env.RATE_LIMIT_BURST_WRITE ?? "", 10) || 25, // per IP/5s
  search: Number.parseInt(process.env.RATE_LIMIT_BURST_SEARCH ?? "", 10) || 25, // per IP/5s
  user: Number.parseInt(process.env.RATE_LIMIT_BURST_USER ?? "", 10) || 250, // per token/5s
};

const KEY_PREFIX = "rl:v1";

// ─── In-memory fallback (per instance, Redis down) ────────────────

interface MemoryWindow {
  count: number;
  resetAt: number;
}

const memoryWindows = new Map<string, MemoryWindow>();
let lastCleanup = Date.now();

function memoryIncrement(key: string, windowSeconds: number = WINDOW_SECONDS): { count: number; resetAt: number } {
  const now = Date.now();

  // Occasional sweep so the map doesn't grow unbounded under abuse.
  if (now - lastCleanup > 30_000) {
    lastCleanup = now;
    for (const [k, w] of memoryWindows) {
      if (w.resetAt <= now) memoryWindows.delete(k);
    }
  }

  const existing = memoryWindows.get(key);
  if (existing && existing.resetAt > now) {
    existing.count += 1;
    return existing;
  }
  const fresh = { count: 1, resetAt: now + windowSeconds * 1000 };
  memoryWindows.set(key, fresh);
  return fresh;
}

// ─── Redis fixed windows ───────────────────────────────────────────

// Each API request consumes both a sustained-window bucket and a burst bucket.
// Send all four INCR/EXPIRE operations in one bridge call rather than making
// separate HTTPS requests for each bucket. This materially reduces bridge
// fan-out when Vercel scales out across many serverless instances.
interface RateWindow {
  count: number;
  resetAt: number;
}

interface RedisRateWindows {
  regular: RateWindow;
  burst: RateWindow;
}

async function redisIncrementPair(
  key: string,
  windowSeconds: number,
  burstKey: string,
  burstWindowSeconds: number,
): Promise<RedisRateWindows | null> {
  const redis = getRedis();
  if (!redis || !isRedisConnected()) return null;

  try {
    const now = Date.now();
    const window = Math.floor(now / (windowSeconds * 1000));
    const burstWindow = Math.floor(now / (burstWindowSeconds * 1000));
    const redisKey = `${KEY_PREFIX}:${key}:${window}`;
    const redisBurstKey = `${KEY_PREFIX}:${burstKey}:${burstWindow}`;

    const pipeline = redis.pipeline();
    pipeline.incr(redisKey);
    pipeline.expire(redisKey, windowSeconds + 5);
    pipeline.incr(redisBurstKey);
    pipeline.expire(redisBurstKey, burstWindowSeconds + 5);

    const replies: Array<[Error | null, unknown]> = await pipeline.exec();
    if (replies.length !== 4) throw new Error("Unexpected Redis rate-limit pipeline reply count");
    const failed = replies.find(([err]) => err !== null);
    if (failed) throw failed[0];

    const regularCount = Number(replies[0][1]);
    const burstCount = Number(replies[2][1]);
    if (!Number.isFinite(regularCount) || !Number.isFinite(burstCount)) {
      throw new Error("Redis returned a non-numeric rate-limit counter");
    }

    return {
      regular: { count: regularCount, resetAt: (window + 1) * windowSeconds * 1000 },
      burst: { count: burstCount, resetAt: (burstWindow + 1) * burstWindowSeconds * 1000 },
    };
  } catch (err) {
    logger.error({ err }, "Rate limiter Redis error (failing open)");
    return null;
  }
}
// ─── Identity helpers ─────────────────────────────────────────────

export function clientIp(req: Request): string {
  try {
    // Prefer platform-authored headers: Vercel overwrites x-forwarded-for with
    // the real client IP (it can't be forged by the client) and reflects it in
    // x-vercel-forwarded-for. Behind a self-hosted reverse proxy (which
    // appends), the rightmost token is the hop closest to us — the only one a
    // client cannot author. Order matters: x-real-ip is set by some proxies but
    // not stripped by others, so it must never be consulted ahead of a trusted
    // x-forwarded-for, or a client-supplied value becomes the rate-limit key.
    const vercelIp = req.headers?.["x-vercel-forwarded-for"];
    if (typeof vercelIp === "string" && vercelIp.length > 0) return vercelIp.trim();

    const xff = req.headers?.["x-forwarded-for"];
    if (typeof xff === "string" && xff.length > 0) {
      const tokens = xff.split(",").map((t) => t.trim()).filter(Boolean);
      const rightmost = tokens[tokens.length - 1];
      if (rightmost) return rightmost;
    }

    const realIp = req.headers?.["x-real-ip"];
    if (typeof realIp === "string" && realIp.length > 0) return realIp.trim();

    if (req.socket?.remoteAddress) return req.socket.remoteAddress;
    if ((req as any).connection?.remoteAddress) return (req as any).connection.remoteAddress;
    if (req.ip) return req.ip;
  } catch {
    /* safely fallback when running in serverless environments */
  }
  return "unknown";
}

/** Stable per-token key without decoding the JWT — hash it. */
function tokenKey(req: Request): string | null {
  const auth = req.headers.authorization;
  if (!auth?.startsWith("Bearer ")) return null;
  const token = auth.slice(7);
  if (token.length < 10) return null;
  const hash = createHash("sha256").update(token).digest("base64url");
  return hash.slice(0, 32);
}

// ─── Headers / response ───────────────────────────────────────────

function sendLimited(res: Response, limit: number, resetAt: number, bucket: string): void {
  const retryAfter = Math.max(1, Math.ceil((resetAt - Date.now()) / 1000));
  res.set({
    "RateLimit-Limit": String(limit),
    "RateLimit-Remaining": "0",
    "RateLimit-Reset": String(Math.ceil(resetAt / 1000)),
    "Retry-After": String(retryAfter),
  });
  res.status(429).json({ error: "Too many requests", bucket });
}

// ─── Middleware ───────────────────────────────────────────────────

interface RateLimitOptions {
  bucket: "read" | "write" | "search" | "user";
  /** Override the bucket's default limit (mainly for tests / special routes). */
  limit?: number;
  /** Override the bucket's default burst-window limit. */
  burstLimit?: number;
  /** Key the limit by this instead of client IP (e.g. auth token hash). */
  keyFn?: (req: Request) => string | null;
  /** Skip certain paths (e.g. health checks). Matched on req.path. */
  skip?: (req: Request) => boolean;
}

export function rateLimit(options: RateLimitOptions) {
  const limit = options.limit ?? LIMITS[options.bucket];
  const burstLimit = options.burstLimit ?? BURST_LIMITS[options.bucket];

  return async (req: Request, res: Response, next: NextFunction) => {
    if (!ENABLED) {
      next();
      return;
    }
    if (options.skip?.(req)) {
      next();
      return;
    }

    const keyPart = options.keyFn?.(req) ?? clientIp(req);

    // Sustained and burst limits share one Redis HTTPS pipeline so one API
    // request creates one bridge call instead of one call per counter/window.
    const key = `${options.bucket}:${keyPart}`;
    const burstKey = `burst:${key}`;
    const sharedWindows = await redisIncrementPair(
      key,
      WINDOW_SECONDS,
      burstKey,
      BURST_WINDOW_SECONDS,
    );
    const result = sharedWindows?.regular ?? memoryIncrement(key);
    const burstResult = sharedWindows?.burst ?? memoryIncrement(burstKey, BURST_WINDOW_SECONDS);

    // Whichever window trips first wins the 429. Send the tighter reset so
    // clients back off the shortest amount that actually clears the trip.
    const trip = result.count > limit
      ? { limit, resetAt: result.resetAt, bucket: options.bucket, count: result.count }
      : burstResult.count > burstLimit
        ? { limit: burstLimit, resetAt: burstResult.resetAt, bucket: `${options.bucket}:burst`, count: burstResult.count }
        : null;

    if (trip) {
      sendLimited(res, trip.limit, trip.resetAt, trip.bucket);
      return;
    }

    res.set("RateLimit-Limit", String(limit));
    res.set("RateLimit-Remaining", String(Math.max(0, limit - result.count)));
    res.set("RateLimit-Burst-Limit", String(burstLimit));
    res.set("RateLimit-Burst-Remaining", String(Math.max(0, burstLimit - burstResult.count)));
    next();
  };
}

/**
 * Global /api limiter: per-IP with a method-aware budget (reads vs writes)
 * plus a per-auth-token bucket for authenticated traffic. Only the health
 * check and the cron-triggered cache warm are exempt. The PUBLIC edge cache
 * (/api/cache GET/POST/DELETE) and admin cache routes stay rate-limited so
 * the shared cache can't be used as an unbounded write surface.
 */
export const globalRateLimiter = rateLimit({
  bucket: "read",
  skip: (req) => req.path === "/healthz" || req.path === "/cache/warm",
});

/** Convenience: per-token (authenticated) limiter for expensive endpoints. */
export function authenticatedRateLimit(overrides: { limit?: number; burstLimit?: number } = {}) {
  return rateLimit({
    bucket: "user",
    keyFn: tokenKey,
    ...overrides,
  });
}

/** Visible for tests. */
export function _resetMemoryWindowsForTests(): void {
  memoryWindows.clear();
  lastCleanup = Date.now();
}

/** Visible for tests. */
export function _limitsForTests(): typeof LIMITS {
  return LIMITS;
}

/** Visible for tests. */
export function _burstLimitsForTests(): typeof BURST_LIMITS {
  return BURST_LIMITS;
}
