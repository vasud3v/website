import { Router, type Request, type Response } from "express";
import { clientIp, rateLimit } from "../middleware/rate-limit.js";
import { supabase } from "../lib/supabase.js";
import {
  PUBLIC_CLIP_COLS,
  TRENDING_WINDOW_DAYS,
  buildClipViewerKey,
  isMissingClipViewSchemaError,
  isMissingFeedbackSchemaError,
  isMissingTrendingRpcError,
  isMissingViewDedupSchemaError,
  parseClipFeedbackPayload,
  parsePublicClipFilters,
  utcDateKey,
  type PublicClipFilters,
} from "../lib/clip-discovery.js";
import { isMissingRelationError, isUuid } from "../lib/clip-moderation.js";

/**
 * Phase 6 + 7 — public clip discovery, views, and shareable clip links.
 *
 *   GET  /clips                  list ready public clips (new/popular/trending, kind, performer)
 *   GET  /clips/:id              fetch one ready public clip (deep links)
 *   POST /clips/:id/view         record one unique daily view on a ready public clip
 *   POST /clips/:id/feedback     record anonymized watch-time feedback for the ML ranker
 *
 * Anonymous endpoints; all writes go through atomic SQL RPCs or the
 * service-role client. Response rows carry only public clip columns.
 */

const router = Router();
const viewLimiter = rateLimit({ bucket: "write", limit: 120, burstLimit: 20 });
const feedbackLimiter = rateLimit({ bucket: "write", limit: 180, burstLimit: 30 });
const UNAVAILABLE = "Clip discovery is not available yet";
const VIEW_UNAVAILABLE = "Clip views are not available yet";

async function recordingsByIds(ids: string[]): Promise<Map<string, Record<string, unknown>>> {
  const map = new Map<string, Record<string, unknown>>();
  if (ids.length === 0) return map;
  const { data, error } = await supabase
    .from("recordings")
    .select("id,username,room_title,thumbnail_url,duration,timestamp")
    .in("id", ids);
  if (error) {
    console.warn("clip discovery recording enrichment failed", error);
    return map;
  }
  for (const rec of Array.isArray(data) ? data : []) {
    if (rec && typeof rec.id === "string") map.set(rec.id, rec);
  }
  return map;
}

async function enrichClips(
  rows: Record<string, unknown>[],
): Promise<Array<Record<string, unknown>>> {
  const recIds = Array.from(
    new Set(
      rows
        .map((row) => row?.recording_id)
        .filter((id): id is string => typeof id === "string" && id.length > 0),
    ),
  );
  const recordings = await recordingsByIds(recIds);
  return rows.map((row) => ({
    ...row,
    recording:
      typeof row?.recording_id === "string"
        ? recordings.get(row.recording_id) ?? null
        : null,
  }));
}

function logDiscoveryError(req: Request, err: unknown, message: string, extra: Record<string, unknown> = {}) {
  req.log?.error?.({ err, ...extra }, message);
}

/** Resolve the signed-in user from an optional bearer token, if valid. */
async function optionalUserId(req: Request): Promise<string | null> {
  const raw = req.headers?.authorization;
  if (typeof raw !== "string" || !raw.startsWith("Bearer ")) return null;
  const token = raw.slice(7).trim();
  if (!token) return null;
  try {
    const { data, error } = await supabase.auth.getUser(token);
    if (error) return null;
    return data?.user?.id ?? null;
  } catch {
    return null;
  }
}

/**
 * Attach `liked_by_me` to public clip rows. Supplementary: if the likes table
 * is unavailable or the query fails, every row simply reports false.
 */
async function attachLikedByMe(
  rows: Record<string, unknown>[],
  userId: string | null,
): Promise<Array<Record<string, unknown>>> {
  if (!userId || rows.length === 0) {
    return rows.map((row) => ({ ...row, liked_by_me: false }));
  }
  const ids = rows
    .map((row) => row.id)
    .filter((id): id is string => typeof id === "string" && id.length > 0);
  if (ids.length === 0) {
    return rows.map((row) => ({ ...row, liked_by_me: false }));
  }
  const liked = new Set<string>();
  try {
    const { data, error } = await supabase
      .from("clip_likes")
      .select("clip_id")
      .eq("user_id", userId)
      .in("clip_id", ids);
    if (error) {
      if (!isMissingRelationError(error)) {
        console.warn("clip discovery liked_by_me lookup failed", error);
      }
    } else {
      for (const row of Array.isArray(data) ? data : []) {
        if (row && typeof row.clip_id === "string") liked.add(row.clip_id);
      }
    }
  } catch (err) {
    console.warn("clip discovery liked_by_me lookup threw", err);
  }
  return rows.map((row) => ({
    ...row,
    liked_by_me: typeof row.id === "string" && liked.has(row.id),
  }));
}

async function queryBasicClipPage(
  filters: PublicClipFilters,
  sort: "new" | "popular" | "liked",
): Promise<{ data: unknown; error: unknown; count: number | null }> {
  let query = supabase
    .from("clips")
    .select(PUBLIC_CLIP_COLS, { count: "exact" })
    .eq("status", "ready")
    .is("deleted_at", null)
    .not("clip_url", "is", null)
    .range(filters.offset, filters.offset + filters.limit - 1);

  if (filters.kind) query = query.eq("kind", filters.kind);
  if (filters.performer) query = query.eq("performer_key", filters.performer);

  if (sort === "liked") {
    query = query
      .order("like_count", { ascending: false })
      .order("created_at", { ascending: false });
  } else if (sort === "popular") {
    query = query
      .order("view_count", { ascending: false })
      .order("created_at", { ascending: false });
  } else {
    query = query.order("created_at", { ascending: false });
  }

  return (await query) as { data: unknown; error: unknown; count: number | null };
}

router.get("/clips", async (req: Request, res: Response) => {
  const parsed = parsePublicClipFilters(req.query as Record<string, unknown>);
  if (!parsed.ok) {
    res.status(400).json({ error: parsed.error });
    return;
  }
  const filters = parsed.value;

  try {
    const viewerId = await optionalUserId(req);
    if (filters.sort === "trending") {
      const { data, error } = await supabase.rpc("get_trending_clips", {
        p_days: TRENDING_WINDOW_DAYS,
        p_limit: filters.limit,
        p_offset: filters.offset,
        p_kind: filters.kind,
        p_performer: filters.performer,
      });

      if (!error) {
        const rawRows = Array.isArray(data) ? (data as Record<string, unknown>[]) : [];
        const totalRaw =
          rawRows.length > 0 ? Number(rawRows[0]?.total_count) : 0;
        const rows = rawRows.map((row) => {
          const { total_count: _total, ...clip } = row;
          return clip;
        });
        const clips = await attachLikedByMe(await enrichClips(rows), viewerId);
        res.json({
          clips,
          total: Number.isFinite(totalRaw) ? totalRaw : clips.length,
          limit: filters.limit,
          offset: filters.offset,
        });
        return;
      }

      if (!isMissingTrendingRpcError(error)) {
        logDiscoveryError(req, error, "GET /clips trending RPC failed");
        if (isMissingRelationError(error) || isMissingClipViewSchemaError(error)) {
          res.status(503).json({ error: UNAVAILABLE });
        } else {
          res.status(500).json({ error: "Failed to load clips" });
        }
        return;
      }
      // Phase 7 migration not applied yet: degrade to popular ordering.
      req.log?.warn?.({ err: error }, "GET /clips trending RPC unavailable, falling back to popular");
    }

    const basicSort =
      filters.sort === "new" ? "new" : filters.sort === "liked" ? "liked" : "popular";
    const { data, error, count } = await queryBasicClipPage(filters, basicSort);
    if (error) {
      logDiscoveryError(req, error, "GET /clips query failed");
      if (isMissingRelationError(error) || isMissingClipViewSchemaError(error)) {
        res.status(503).json({ error: UNAVAILABLE });
      } else {
        res.status(500).json({ error: "Failed to load clips" });
      }
      return;
    }

    const rows = Array.isArray(data) ? (data as Record<string, unknown>[]) : [];
    const clips = await attachLikedByMe(await enrichClips(rows), viewerId);
    res.json({
      clips,
      total: count ?? clips.length,
      limit: filters.limit,
      offset: filters.offset,
    });
  } catch (err) {
    logDiscoveryError(req, err, "GET /clips unexpected error");
    res.status(500).json({ error: "Failed to load clips" });
  }
});

router.get("/clips/:id", async (req: Request, res: Response) => {
  const clipId = typeof req.params.id === "string" ? req.params.id.trim() : "";
  if (!isUuid(clipId)) {
    res.status(400).json({ error: "Invalid clip id" });
    return;
  }

  try {
    const { data, error } = await supabase
      .from("clips")
      .select(PUBLIC_CLIP_COLS)
      .eq("id", clipId)
      .eq("status", "ready")
      .is("deleted_at", null)
      .not("clip_url", "is", null)
      .maybeSingle();

    if (error) {
      logDiscoveryError(req, error, "GET /clips/:id failed", { clipId });
      if (isMissingRelationError(error) || isMissingClipViewSchemaError(error)) {
        res.status(503).json({ error: UNAVAILABLE });
      } else {
        res.status(500).json({ error: "Failed to load clip" });
      }
      return;
    }
    if (!data) {
      res.status(404).json({ error: "Clip not found" });
      return;
    }

    const viewerId = await optionalUserId(req);
    const [clip] = await attachLikedByMe(
      await enrichClips([data as Record<string, unknown>]),
      viewerId,
    );
    res.json({ clip });
  } catch (err) {
    logDiscoveryError(req, err, "GET /clips/:id unexpected error", { clipId });
    res.status(500).json({ error: "Failed to load clip" });
  }
});

router.post("/clips/:id/view", viewLimiter, async (req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  const clipId = typeof req.params.id === "string" ? req.params.id.trim() : "";
  if (!isUuid(clipId)) {
    res.status(400).json({ error: "Invalid clip id" });
    return;
  }

  const headers = req.headers ?? {};
  const userAgent =
    typeof headers["user-agent"] === "string" ? headers["user-agent"] : "unknown";
  const viewerKey = buildClipViewerKey(
    clientIp(req),
    userAgent,
    utcDateKey(),
    process.env.CLIP_VIEW_SALT || "vault-clip-views-v1",
  );

  try {
    const { data, error } = await supabase.rpc("record_clip_view", {
      p_clip_id: clipId,
      p_viewer_key: viewerKey,
    });

    if (!error) {
      const first = Array.isArray(data) ? data[0] : data;
      const row = first && typeof first === "object" ? (first as Record<string, unknown>) : null;
      const viewCount = Number(row?.view_count);
      if (!row || row.view_count == null || !Number.isFinite(viewCount)) {
        res.status(404).json({ error: "Clip not found" });
        return;
      }
      res.json({ view_count: viewCount, counted: Boolean(row?.counted) });
      return;
    }

    if (!isMissingViewDedupSchemaError(error)) {
      logDiscoveryError(req, error, "POST /clips/:id/view failed", { clipId });
      if (isMissingRelationError(error) || isMissingClipViewSchemaError(error)) {
        res.status(503).json({ error: VIEW_UNAVAILABLE });
      } else {
        res.status(500).json({ error: "Failed to record clip view" });
      }
      return;
    }
    // Phase 7 migration not applied yet: fall back to counter-only views.
    req.log?.warn?.({ err: error }, "POST /clips/:id/view dedup RPC unavailable, falling back");
  } catch (err) {
    logDiscoveryError(req, err, "POST /clips/:id/view unexpected error", { clipId });
    res.status(500).json({ error: "Failed to record clip view" });
    return;
  }

  try {
    const { data, error } = await supabase.rpc("increment_clip_view", {
      p_clip_id: clipId,
    });

    if (error) {
      logDiscoveryError(req, error, "POST /clips/:id/view fallback failed", { clipId });
      if (isMissingRelationError(error) || isMissingClipViewSchemaError(error)) {
        res.status(503).json({ error: VIEW_UNAVAILABLE });
      } else {
        res.status(500).json({ error: "Failed to record clip view" });
      }
      return;
    }

    const viewCount = typeof data === "number" ? data : Number(data);
    if (data === null || data === undefined || !Number.isFinite(viewCount)) {
      res.status(404).json({ error: "Clip not found" });
      return;
    }

    res.json({ view_count: viewCount, counted: true });
  } catch (err) {
    logDiscoveryError(req, err, "POST /clips/:id/view fallback unexpected error", { clipId });
    res.status(500).json({ error: "Failed to record clip view" });
  }
});

router.post("/clips/:id/feedback", feedbackLimiter, async (req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  const clipId = typeof req.params.id === "string" ? req.params.id.trim() : "";
  if (!isUuid(clipId)) {
    res.status(400).json({ error: "Invalid clip id" });
    return;
  }
  const parsed = parseClipFeedbackPayload(req.body);
  if (!parsed.ok) {
    res.status(400).json({ error: parsed.error });
    return;
  }
  const payload = parsed.value;

  const headers = req.headers ?? {};
  const userAgent =
    typeof headers["user-agent"] === "string" ? headers["user-agent"] : "unknown";
  // Daily salted hash only: no raw IP/UA ever reaches the feedback table.
  const viewerKey = buildClipViewerKey(
    clientIp(req),
    userAgent,
    utcDateKey(),
    process.env.CLIP_VIEW_SALT || "vault-clip-views-v1",
  );

  try {
    const { data: clipRow, error: clipErr } = await supabase
      .from("clips")
      .select("id")
      .eq("id", clipId)
      .eq("status", "ready")
      .is("deleted_at", null)
      .maybeSingle();
    if (clipErr) {
      logDiscoveryError(req, clipErr, "POST /clips/:id/feedback clip lookup failed", { clipId });
      if (isMissingRelationError(clipErr) || isMissingClipViewSchemaError(clipErr)) {
        res.status(503).json({ error: UNAVAILABLE });
      } else {
        res.status(500).json({ error: "Failed to record clip feedback" });
      }
      return;
    }
    if (!clipRow) {
      res.status(404).json({ error: "Clip not found" });
      return;
    }

    const { error } = await supabase.from("clip_feedback").insert({
      clip_id: clipId,
      viewer_key: viewerKey,
      event_type: payload.event_type,
      watched_ms: payload.watched_ms,
      duration_ms: payload.duration_ms,
      completion_pct: payload.completion_pct,
      placement: payload.placement,
    });
    if (error) {
      if (isMissingFeedbackSchemaError(error)) {
        // Migration 044 not applied yet: accept and drop so players stay quiet.
        req.log?.warn?.({ err: error }, "POST /clips/:id/feedback schema unavailable");
        res.status(202).json({ recorded: false });
        return;
      }
      logDiscoveryError(req, error, "POST /clips/:id/feedback insert failed", { clipId });
      res.status(500).json({ error: "Failed to record clip feedback" });
      return;
    }
    res.status(202).json({ recorded: true });
  } catch (err) {
    logDiscoveryError(req, err, "POST /clips/:id/feedback unexpected error", { clipId });
    res.status(500).json({ error: "Failed to record clip feedback" });
  }
});

export default router;
