import { Router, type Request, type Response } from "express";
import { requireAuth } from "../middleware/auth.js";
import { authenticatedRateLimit } from "../middleware/rate-limit.js";
import { supabase } from "../lib/supabase.js";
import { isMissingRelationError, isUuid } from "../lib/clip-moderation.js";
import { isMissingLikeSchemaError } from "../lib/clip-discovery.js";

/**
 * Phase 8 — authenticated clip likes.
 *
 *   GET    /clips/:id/like   current user's like state + total like count
 *   POST   /clips/:id/like   idempotently like a ready public clip
 *   DELETE /clips/:id/like   idempotently remove the user's like
 *
 * Likes are stored in service-role-only public.clip_likes; a DB trigger keeps
 * public.clips.like_count in sync. Non-ready or hidden clips are 404.
 */

const router = Router();
const likeLimiter = authenticatedRateLimit({ limit: 60, burstLimit: 15 });
const UNAVAILABLE = "Clip likes are not available yet";

function noStore(res: Response) {
  res.setHeader("Cache-Control", "no-store");
}

function fail(
  req: Request,
  res: Response,
  error: unknown,
  clipId: string,
  message: string,
) {
  req.log?.error?.({ err: error, clipId }, message);
  if (isMissingRelationError(error) || isMissingLikeSchemaError(error)) {
    res.status(503).json({ error: UNAVAILABLE });
  } else {
    res.status(500).json({ error: message });
  }
}

async function lookupReadyClip(clipId: string) {
  return supabase
    .from("clips")
    .select("id,like_count")
    .eq("id", clipId)
    .eq("status", "ready")
    .is("deleted_at", null)
    .maybeSingle();
}

router.get("/clips/:id/like", requireAuth, async (req: Request, res: Response) => {
  noStore(res);
  const userId = req.user?.id;
  if (!userId) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  const clipId = typeof req.params.id === "string" ? req.params.id.trim() : "";
  if (!isUuid(clipId)) {
    res.status(400).json({ error: "Invalid clip id" });
    return;
  }

  try {
    const { data: clip, error: clipError } = await lookupReadyClip(clipId);
    if (clipError) {
      fail(req, res, clipError, clipId, "Failed to load clip like status");
      return;
    }
    if (!clip) {
      res.status(404).json({ error: "Clip not found" });
      return;
    }

    const { data: like, error: likeError } = await supabase
      .from("clip_likes")
      .select("clip_id")
      .eq("clip_id", clipId)
      .eq("user_id", userId)
      .maybeSingle();

    if (likeError) {
      fail(req, res, likeError, clipId, "Failed to load clip like status");
      return;
    }

    res.json({
      liked: Boolean(like),
      like_count: Math.max(0, Number(clip.like_count) || 0),
    });
  } catch (err) {
    fail(req, res, err, clipId, "Failed to load clip like status");
  }
});

router.post(
  "/clips/:id/like",
  requireAuth,
  likeLimiter,
  async (req: Request, res: Response) => {
    noStore(res);
    const userId = req.user?.id;
    if (!userId) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    const clipId = typeof req.params.id === "string" ? req.params.id.trim() : "";
    if (!isUuid(clipId)) {
      res.status(400).json({ error: "Invalid clip id" });
      return;
    }

    try {
      const { data: clip, error: clipError } = await lookupReadyClip(clipId);
      if (clipError) {
        fail(req, res, clipError, clipId, "Failed to like clip");
        return;
      }
      if (!clip) {
        res.status(404).json({ error: "Clip not found" });
        return;
      }

      const { error: upsertError } = await supabase
        .from("clip_likes")
        .upsert(
          { clip_id: clipId, user_id: userId },
          { onConflict: "clip_id,user_id", ignoreDuplicates: true },
        );
      if (upsertError) {
        fail(req, res, upsertError, clipId, "Failed to like clip");
        return;
      }

      const { data: refreshed, error: refreshError } = await supabase
        .from("clips")
        .select("like_count")
        .eq("id", clipId)
        .maybeSingle();
      if (refreshError) {
        fail(req, res, refreshError, clipId, "Failed to like clip");
        return;
      }

      res.json({
        liked: true,
        like_count: Math.max(0, Number(refreshed?.like_count) || 0),
      });
    } catch (err) {
      fail(req, res, err, clipId, "Failed to like clip");
    }
  },
);

router.delete(
  "/clips/:id/like",
  requireAuth,
  likeLimiter,
  async (req: Request, res: Response) => {
    noStore(res);
    const userId = req.user?.id;
    if (!userId) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    const clipId = typeof req.params.id === "string" ? req.params.id.trim() : "";
    if (!isUuid(clipId)) {
      res.status(400).json({ error: "Invalid clip id" });
      return;
    }

    try {
      const { data: clip, error: clipError } = await lookupReadyClip(clipId);
      if (clipError) {
        fail(req, res, clipError, clipId, "Failed to unlike clip");
        return;
      }
      if (!clip) {
        res.status(404).json({ error: "Clip not found" });
        return;
      }

      const { error: deleteError } = await supabase
        .from("clip_likes")
        .delete()
        .eq("clip_id", clipId)
        .eq("user_id", userId);
      if (deleteError) {
        fail(req, res, deleteError, clipId, "Failed to unlike clip");
        return;
      }

      const { data: refreshed, error: refreshError } = await supabase
        .from("clips")
        .select("like_count")
        .eq("id", clipId)
        .maybeSingle();
      if (refreshError) {
        fail(req, res, refreshError, clipId, "Failed to unlike clip");
        return;
      }

      res.json({
        liked: false,
        like_count: Math.max(0, Number(refreshed?.like_count) || 0),
      });
    } catch (err) {
      fail(req, res, err, clipId, "Failed to unlike clip");
    }
  },
);

export default router;
