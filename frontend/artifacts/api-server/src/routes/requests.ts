import { Router } from "express";
import { supabase } from "../lib/supabase.js";
import { notifyUser } from "../lib/notify.js";
import { logger } from "../lib/logger.js";
import { addRequestToPool, MissingPerformerError } from "../lib/request-pool.js";
import { notifyRequestStatusChange } from "../lib/request-notifications.js";
import { invalidateOnSuccess } from "../middleware/cache.js";
import { requireAuth } from "../middleware/auth.js";
import { requireRole } from "../middleware/requireRole.js";
import { escapeLikePattern } from "../lib/sql-like.js";

const router = Router();

const admin = requireRole("admin");

const REQUEST_COLS = "id,user_id,platform,performer_username,stream_link,notes,priority,status,created_at";

/**
 * Performer usernames end up in profile URLs and are compared with ILIKE, so
 * they must be limited to the same charset the lookup endpoint accepts.
 * Without this, a username like `ab%cd` or `a_b` becomes a wildcard pattern in
 * the archive / DVR-fleet duplicate checks and can match an unrelated performer
 * (falsely rejecting the request, or attaching it to the wrong channel).
 */
const USERNAME_RE = /^[a-zA-Z0-9_.-]{1,100}$/;

router.get("/requests", requireAuth, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from("requests")
      .select(REQUEST_COLS)
      .eq("user_id", req.user!.id)
      .order("created_at", { ascending: false })
      .limit(200);

    if (error) {
      req.log?.error?.({ err: error }, "GET /requests supabase error");
      res.json([]);
      return;
    }
    res.json(data ?? []);
  } catch {
    res.json([]);
  }
});

router.post("/requests", requireAuth, async (req, res) => {
  const { platform, performer_username, stream_link, notes, priority } = req.body as {
    platform?: string;
    performer_username?: string;
    stream_link?: string;
    notes?: string;
    priority?: string;
  };

  if (!platform || !["chaturbate", "stripchat"].includes(platform)) {
    res.status(400).json({ error: "platform is required and must be 'chaturbate' or 'stripchat'" });
    return;
  }

  if (!performer_username && !stream_link) {
    res.status(400).json({ error: "performer_username or stream_link is required" });
    return;
  }

  // Security input validation: prevent XSS / malicious schemes and payload size DoS
  if (stream_link !== undefined && stream_link !== null && stream_link !== "") {
    if (typeof stream_link !== "string" || stream_link.trim().length > 2048 || !/^https?:\/\//i.test(stream_link.trim())) {
      res.status(400).json({ error: "stream_link must be a valid http(s) URL (max 2048 chars)" });
      return;
    }
  }

  if (performer_username !== undefined && performer_username !== null && performer_username !== "") {
    if (typeof performer_username !== "string" || performer_username.trim().length > 100) {
      res.status(400).json({ error: "performer_username must be a string up to 100 characters" });
      return;
    }
    if (!USERNAME_RE.test(performer_username.trim())) {
      res.status(400).json({
        error: "performer_username may only contain letters, numbers, underscores, periods, or hyphens",
      });
      return;
    }
  }

  if (notes !== undefined && notes !== null && notes !== "") {
    if (typeof notes !== "string" || notes.trim().length > 1000) {
      res.status(400).json({ error: "notes must be a string up to 1000 characters" });
      return;
    }
  }

  // Normalize inputs to avoid case-sensitivity discrepancies and whitespace bugs
  const cleanUsername =
    typeof performer_username === "string" && performer_username.trim().length > 0
      ? performer_username.trim().toLowerCase()
      : undefined;
  const cleanLink =
    typeof stream_link === "string" && stream_link.trim().length > 0
      ? stream_link.trim()
      : undefined;

  const validPriority = ["low", "normal", "high"].includes(priority ?? "") ? priority : "normal";

  // 1. If the performer already has recordings in the archive, reject the request
  // immediately — there's nothing to capture.
  if (cleanUsername) {
    try {
      const { count, error } = await supabase
        .from("recordings_with_links")
        .select("id", { count: "exact", head: true })
        .ilike("username", escapeLikePattern(cleanUsername))
        .not("links", "is", "null");

      if (error) throw error;
      const recordingCount = count ?? 0;
      if (recordingCount > 0) {
        res.status(409).json({
          error: `@${cleanUsername} already has ${recordingCount} recording${recordingCount === 1 ? "" : "s"} in the archive.`,
          recording_count: recordingCount,
        });
        return;
      }
    } catch (err) {
      req.log?.error?.({ err }, "[requests] existing-recordings check failed") ??
        logger.error({ err }, "[requests] existing-recordings check failed");
      // If the check fails, fall through to the normal flow
    }
  }

  // 2. Check if the performer is already claimed / monitored in the DVR fleet pool (channel_assignments).
  let alreadyTracked = false;
  if (cleanUsername) {
    try {
      const { data: assignment } = await supabase
        .from("channel_assignments")
        .select("assigned_node, status")
        .ilike("username", escapeLikePattern(cleanUsername))
        .eq("site", platform)
        .maybeSingle();

      if (assignment && ["claimed", "recording", "unassigned"].includes(assignment.status)) {
        alreadyTracked = true;
      }
    } catch (err) {
      req.log?.error?.({ err }, "[requests] channel_assignments check failed") ??
        logger.error({ err }, "[requests] channel_assignments check failed");
    }
  }

  // 3. Prevent duplicate requests: a user cannot request the same performer on the
  // same platform more than once. If a duplicate is attempted, return the
  // existing request instead of creating a redundant channel.
  const dedupeKey = cleanUsername ? cleanUsername : cleanLink;
  if (dedupeKey) {
    try {
      const existing = await findDuplicate(req.user!.id, platform, cleanUsername, cleanLink);
      if (existing) {
        res.status(200).json({
          ...existing,
          already_tracked: alreadyTracked,
          message: alreadyTracked
            ? `@${cleanUsername} is already being tracked by our DVR fleet! You are registered for notifications when their next stream is captured.`
            : undefined,
        });
        return;
      }
    } catch {
      // If the dedupe check fails, fall through to the insert attempt.
    }
  }

  try {
    // If already tracked by a DVR node, mark approved automatically so user
    // gets immediate notification when the stream is uploaded.
    const initialStatus = alreadyTracked ? "approved" : "pending";

    const { data: created, error } = await supabase
      .from("requests")
      .insert({
        user_id: req.user!.id,
        platform,
        performer_username: cleanUsername ?? null,
        stream_link: cleanLink ?? null,
        notes: notes ? notes.trim() : null,
        priority: validPriority,
        status: initialStatus,
      })
      .select(REQUEST_COLS)
      .single();

    if (error) throw error;

    const userMessage = alreadyTracked
      ? `Good news! @${cleanUsername} is already being tracked by our DVR fleet. We've added you to the alert list and will notify you as soon as their next stream is ready!`
      : `Your request for @${cleanUsername ?? "a performer"} on ${platform} has been submitted and is pending review.`;

    // Confirmation notification for the requester
    await notifyUser({
      userId: created.user_id,
      type: "request_submitted",
      message: userMessage,
      relatedId: String(created.id),
    });

    res.status(201).json({
      ...created,
      already_tracked: alreadyTracked,
      message: userMessage,
    });
  } catch (err) {
    // Catch: unique-violation from the index, or any other error.
    // Return the existing row if this was a duplicate.
    try {
      const existing = await findDuplicate(req.user!.id, platform, cleanUsername, cleanLink);
      if (existing) {
        res.status(200).json({
          ...existing,
          already_tracked: alreadyTracked,
          message: alreadyTracked
            ? `@${cleanUsername} is already being tracked by our DVR fleet! You are registered for notifications when their next stream is captured.`
            : undefined,
        });
        return;
      }
    } catch (dupErr) {
      req.log?.error?.({ err: dupErr }, "[requests] fallback duplicate check failed") ??
        logger.error({ err: dupErr }, "[requests] fallback duplicate check failed");
    }
    req.log?.error?.({ err }, "[requests] insert request failed") ??
      logger.error({ err }, "[requests] insert request failed");
    res.status(500).json({ error: "Failed to submit request. Please try again." });
  }
});

/** Look up a request matching the (user, platform, performer/stream) dedupe key. */
async function findDuplicate(
  userId: string,
  platform: string,
  performerUsername?: string,
  streamLink?: string,
) {
  let query = supabase
    .from("requests")
    .select(REQUEST_COLS)
    .eq("user_id", userId)
    .eq("platform", platform);

  if (performerUsername) {
    query = query.ilike("performer_username", escapeLikePattern(performerUsername));
  } else {
    query = query.or("performer_username.is.null,performer_username.eq.");
  }

  if (streamLink) {
    query = query.eq("stream_link", streamLink);
  } else {
    query = query.or("stream_link.is.null,stream_link.eq.");
  }

  const { data } = await query.limit(1).maybeSingle();
  return data;
}

router.delete("/requests/:id", requireAuth, async (req, res) => {
  try {
    const id = parseInt(String(req.params.id), 10);
    if (isNaN(id)) {
      res.status(400).json({ error: "Invalid request ID" });
      return;
    }

    const { data, error } = await supabase
      .from("requests")
      .delete()
      .eq("id", id)
      .eq("user_id", req.user!.id)
      .select("id");

    if (error) {
      req.log?.error?.({ err: error }, "DELETE /requests/:id supabase error");
      res.status(500).json({ error: "Failed to delete request" });
      return;
    }

    if (!data || data.length === 0) {
      res.status(404).json({ error: "Request not found or not yours to delete" });
      return;
    }

    // Also clean up related notifications
    try {
      await supabase
        .from("user_notifications")
        .delete()
        .eq("user_id", req.user!.id)
        .eq("related_id", String(id))
        .in("type", ["request_status", "request_submitted"]);
    } catch {
      // Non-critical — don't fail the request if notification cleanup fails
    }

    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: "Failed to delete request" });
  }
});

router.patch("/requests/:id/status", ...admin, invalidateOnSuccess(["performers", "recordings", "stats", "tags"]), async (req, res) => {
  const id = parseInt(String(req.params.id), 10);
  const { status } = req.body as { status?: string };

  const valid = ["pending", "approved", "rejected", "done"];
  if (!status || !valid.includes(status)) {
    res.status(400).json({ error: "status must be one of: pending, approved, rejected, done" });
    return;
  }

  try {
    const { data, error } = await supabase
      .from("requests")
      .update({ status })
      .eq("id", id)
      .select(REQUEST_COLS)
      .single();

    if (error) {
      if (error.code === "PGRST116") {
        res.status(404).json({ error: "Request not found" });
        return;
      }
      throw error;
    }
    if (status === "approved") {
      try {
        await addRequestToPool(data);
      } catch (poolErr: any) {
        if (poolErr instanceof MissingPerformerError) {
          res.status(400).json({ error: poolErr.message });
          return;
        }
        logger.error({ err: poolErr, requestId: id }, "Failed to auto-add approved performer to recording pool");
      }
    }

    // Notify the requester — shared helper so this path and the admin path
    // cannot drift (this route used to change status silently).
    await notifyRequestStatusChange(data);

    res.json(data);
  } catch {
    res.status(500).json({ error: "Failed to update status" });
  }
});

export default router;
