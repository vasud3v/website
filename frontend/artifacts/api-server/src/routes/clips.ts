import { Router } from "express";
import { requireAuth } from "../middleware/auth.js";
import { authenticatedRateLimit } from "../middleware/rate-limit.js";
import { supabase } from "../lib/supabase.js";
import {
  USER_CLIP_COLS,
  USER_CLIP_KIND,
  isUuid,
  parseUserClipBody,
  validateClipAgainstRecording,
} from "../lib/user-clips.js";

/**
 * Phase 4 — user clipmaker API.
 *
 *   POST   /user/clips       create a user_clip + queued clip_jobs row
 *   GET    /user/clips       list the signed-in user's clips (all statuses)
 *   DELETE /user/clips/:id   soft-delete an owned clip and drop its job
 *
 * Authentication is JWT-verified by requireAuth; DB writes use the service
 * role with explicit owner_id filtering so ownership is enforced even though
 * public.clips RLS only exposes ready rows for reading.
 */

const router = Router();

const MAX_PENDING_USER_CLIPS = 5;
const MAX_DAILY_USER_CLIPS = 50;

const createLimiter = authenticatedRateLimit({ limit: 12, burstLimit: 3 });
const deleteLimiter = authenticatedRateLimit({ limit: 30, burstLimit: 10 });

function isClipsTableMissing(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { code?: string; message?: string };
  return (
    e.code === "PGRST205" ||
    e.code === "42P01" ||
    /relation .*clips.* does not exist/i.test(e.message ?? "")
  );
}

router.post("/user/clips", requireAuth, createLimiter, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const userId = req.user?.id;
  if (!userId) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const parsed = parseUserClipBody(req.body);
  if (!parsed.ok) {
    res.status(400).json({ error: parsed.error });
    return;
  }

  try {
    const { data: recording, error: recError } = await supabase
      .from("recordings")
      .select("id,username,duration")
      .eq("id", parsed.value.recordingId)
      .maybeSingle();

    if (recError) {
      req.log?.error?.({ err: recError }, "POST /user/clips recording lookup failed");
      res.status(500).json({ error: "Failed to load recording" });
      return;
    }
    if (!recording) {
      res.status(404).json({ error: "Recording not found" });
      return;
    }

    const username =
      typeof recording.username === "string" ? recording.username.trim() : "";
    if (!username) {
      res.status(422).json({ error: "Recording has no performer to attach a clip to" });
      return;
    }

    const recordingDurationRaw = Number(recording.duration);
    const fitted = validateClipAgainstRecording(
      parsed.value,
      Number.isFinite(recordingDurationRaw) ? recordingDurationRaw : null,
    );
    if (!fitted.ok) {
      res.status(400).json({ error: fitted.error });
      return;
    }

    // Bound per-user queue growth: at most 5 clips in flight and 50/day.
    const { count: pendingCount, error: pendingError } = await supabase
      .from("clips")
      .select("id", { count: "exact", head: true })
      .eq("owner_id", userId)
      .eq("kind", USER_CLIP_KIND)
      .is("deleted_at", null)
      .in("status", ["queued", "processing"]);

    if (pendingError) {
      req.log?.error?.({ err: pendingError }, "POST /user/clips pending count failed");
      if (isClipsTableMissing(pendingError)) {
        res.status(503).json({ error: "Clips are not available yet" });
      } else {
        res.status(500).json({ error: "Failed to create clip" });
      }
      return;
    }
    if ((pendingCount ?? 0) >= MAX_PENDING_USER_CLIPS) {
      res.status(429).json({
        error: `You already have ${MAX_PENDING_USER_CLIPS} clips in progress. Wait for one to finish before creating another.`,
      });
      return;
    }

    const sinceIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const { count: dailyCount, error: dailyError } = await supabase
      .from("clips")
      .select("id", { count: "exact", head: true })
      .eq("owner_id", userId)
      .eq("kind", USER_CLIP_KIND)
      .gte("created_at", sinceIso);

    if (dailyError) {
      req.log?.error?.({ err: dailyError }, "POST /user/clips daily count failed");
      res.status(500).json({ error: "Failed to create clip" });
      return;
    }
    if ((dailyCount ?? 0) >= MAX_DAILY_USER_CLIPS) {
      res.status(429).json({
        error: `You have reached the daily limit of ${MAX_DAILY_USER_CLIPS} clips. Try again tomorrow.`,
      });
      return;
    }

    const nowIso = new Date().toISOString();
    const { data: clipRow, error: insertError } = await supabase
      .from("clips")
      .insert({
        performer_key: username.toLowerCase(),
        performer_username: username,
        recording_id: recording.id,
        owner_id: userId,
        kind: USER_CLIP_KIND,
        source: "user",
        start_sec: fitted.value.startSec,
        duration_sec: fitted.value.durationSec,
        score: 0,
        reason: "user_clip",
        status: "queued",
        updated_at: nowIso,
      })
      .select(USER_CLIP_COLS)
      .single();

    if (insertError || !clipRow) {
      req.log?.error?.({ err: insertError }, "POST /user/clips insert failed");
      if (isClipsTableMissing(insertError)) {
        res.status(503).json({ error: "Clips are not available yet" });
      } else {
        res.status(500).json({ error: "Failed to create clip" });
      }
      return;
    }

    const { error: jobError } = await supabase.from("clip_jobs").insert({
      clip_id: clipRow.id,
      status: "queued",
      attempts: 0,
      max_attempts: 3,
    });

    if (jobError) {
      req.log?.error?.({ err: jobError, clipId: clipRow.id }, "POST /user/clips job enqueue failed");
      // Keep the clip hidden instead of leaving a queued row that can never
      // be processed because it has no job.
      await supabase
        .from("clips")
        .update({
          status: "failed",
          error: "failed to enqueue clip job",
          deleted_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .eq("id", clipRow.id);
      res.status(500).json({ error: "Failed to queue clip" });
      return;
    }

    res.status(201).json({
      clip: {
        ...clipRow,
        recording: { id: recording.id, username },
      },
    });
  } catch (err) {
    req.log?.error?.({ err }, "POST /user/clips unexpected error");
    res.status(500).json({ error: "Failed to create clip" });
  }
});

router.get("/user/clips", requireAuth, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const userId = req.user?.id;
  if (!userId) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const limitRaw = Number.parseInt(String(req.query.limit ?? ""), 10);
  const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 100) : 50;

  try {
    const { data: clipRows, error } = await supabase
      .from("clips")
      .select(USER_CLIP_COLS)
      .eq("owner_id", userId)
      .eq("kind", USER_CLIP_KIND)
      .is("deleted_at", null)
      .order("created_at", { ascending: false })
      .limit(limit);

    if (error) {
      req.log?.error?.({ err: error }, "GET /user/clips fetch failed");
      if (isClipsTableMissing(error)) {
        res.status(503).json({ error: "Clips are not available yet" });
      } else {
        res.status(500).json({ error: "Failed to load clips" });
      }
      return;
    }

    const rows = Array.isArray(clipRows) ? clipRows : [];
    const recordingIds = Array.from(
      new Set(
        rows
          .map((row) => row?.recording_id)
          .filter((id): id is string => typeof id === "string" && id.length > 0),
      ),
    );

    const recordingsById = new Map<string, Record<string, unknown>>();
    if (recordingIds.length > 0) {
      const { data: recRows, error: recError } = await supabase
        .from("recordings")
        .select("id,username,room_title,thumbnail_url,duration,timestamp")
        .in("id", recordingIds);
      if (recError) {
        req.log?.warn?.({ err: recError }, "GET /user/clips recording enrich failed");
      } else if (Array.isArray(recRows)) {
        for (const rec of recRows) {
          if (rec && typeof rec.id === "string") recordingsById.set(rec.id, rec);
        }
      }
    }

    const clips = rows.map((row) => ({
      ...row,
      recording:
        typeof row?.recording_id === "string"
          ? recordingsById.get(row.recording_id) ?? null
          : null,
    }));

    res.json({ clips, total: clips.length });
  } catch (err) {
    req.log?.error?.({ err }, "GET /user/clips unexpected error");
    res.status(500).json({ error: "Failed to load clips" });
  }
});

router.delete("/user/clips/:id", requireAuth, deleteLimiter, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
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
    const { data: clip, error } = await supabase
      .from("clips")
      .select("id,status")
      .eq("id", clipId)
      .eq("owner_id", userId)
      .eq("kind", USER_CLIP_KIND)
      .is("deleted_at", null)
      .maybeSingle();

    if (error) {
      req.log?.error?.({ err: error, clipId }, "DELETE /user/clips lookup failed");
      res.status(500).json({ error: "Failed to delete clip" });
      return;
    }
    if (!clip) {
      // Also covers clips owned by somebody else: never reveal their existence.
      res.status(404).json({ error: "Clip not found" });
      return;
    }

    const nowIso = new Date().toISOString();
    const patch: Record<string, unknown> = {
      deleted_at: nowIso,
      updated_at: nowIso,
    };
    if (clip.status === "queued" || clip.status === "processing") {
      patch.status = "failed";
      patch.error = "deleted by owner";
    }

    const { error: updateError } = await supabase
      .from("clips")
      .update(patch)
      .eq("id", clipId)
      .eq("owner_id", userId);

    if (updateError) {
      req.log?.error?.({ err: updateError, clipId }, "DELETE /user/clips update failed");
      res.status(500).json({ error: "Failed to delete clip" });
      return;
    }

    const { error: jobError } = await supabase
      .from("clip_jobs")
      .delete()
      .eq("clip_id", clipId);
    if (jobError) {
      // The clip is already hidden; a leftover job will fail harmlessly when
      // the worker sees its clip is gone.
      req.log?.warn?.({ err: jobError, clipId }, "DELETE /user/clips job cleanup failed");
    }

    res.json({ ok: true });
  } catch (err) {
    req.log?.error?.({ err, clipId }, "DELETE /user/clips unexpected error");
    res.status(500).json({ error: "Failed to delete clip" });
  }
});

export default router;
