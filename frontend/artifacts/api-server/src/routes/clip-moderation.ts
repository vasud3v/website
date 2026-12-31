import { Router, type Request, type Response } from "express";
import { requireAuth } from "../middleware/auth.js";
import { requireRole } from "../middleware/requireRole.js";
import { authenticatedRateLimit } from "../middleware/rate-limit.js";
import { supabase } from "../lib/supabase.js";
import {
  ADMIN_CLIP_COLS,
  CLIP_REPORT_COLS,
  CLIP_REPORT_STATUSES,
  isMissingRelationError,
  isUniqueViolation,
  isUuid,
  parseClipAdminFilters,
  parseClipModerationAction,
  parseClipReportBody,
  parseClipReportStatusUpdate,
} from "../lib/clip-moderation.js";

/**
 * Phase 5 — clip reporting and admin moderation.
 *
 *   POST  /clips/:id/report              signed-in user reports a ready clip
 *   GET   /admin/clip-reports            moderation queue (filter by status)
 *   PATCH /admin/clip-reports/:id        update report status / admin notes
 *   GET   /admin/clips                   browse clips with filters + report counts
 *   PATCH /admin/clips/:id               hide or restore a clip
 *
 * All DB access uses the service-role client behind requireAuth/requireRole.
 */

const router = Router();
const admin = requireRole("admin");
const reportLimiter = authenticatedRateLimit({ limit: 15, burstLimit: 4 });
const UNAVAILABLE = "Clip moderation is not available yet";

function firstQueryString(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value) && typeof value[0] === "string") return value[0].trim();
  return "";
}

interface ReportCount {
  total: number;
  open: number;
}

async function countReportsByClip(
  clipIds: string[],
): Promise<Map<string, ReportCount>> {
  const counts = new Map<string, ReportCount>();
  if (clipIds.length === 0) return counts;
  const { data, error } = await supabase
    .from("clip_reports")
    .select("clip_id,status")
    .in("clip_id", clipIds);
  if (error) {
    if (!isMissingRelationError(error)) {
      // Report counts are supplementary; never fail the clip query over them.
      console.warn("clip report counts unavailable", error);
    }
    return counts;
  }
  for (const row of Array.isArray(data) ? data : []) {
    const clipId = typeof row?.clip_id === "string" ? row.clip_id : "";
    if (!clipId) continue;
    const current = counts.get(clipId) ?? { total: 0, open: 0 };
    current.total += 1;
    if (row?.status === "pending" || row?.status === "reviewing") current.open += 1;
    counts.set(clipId, current);
  }
  return counts;
}

async function recordingsByIds(ids: string[]): Promise<Map<string, Record<string, unknown>>> {
  const map = new Map<string, Record<string, unknown>>();
  if (ids.length === 0) return map;
  const { data, error } = await supabase
    .from("recordings")
    .select("id,username,room_title,thumbnail_url,duration,timestamp")
    .in("id", ids);
  if (error) {
    console.warn("clip moderation recording enrichment failed", error);
    return map;
  }
  for (const rec of Array.isArray(data) ? data : []) {
    if (rec && typeof rec.id === "string") map.set(rec.id, rec);
  }
  return map;
}

router.post("/clips/:id/report", requireAuth, reportLimiter, async (req: Request, res: Response) => {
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

  const parsed = parseClipReportBody(req.body);
  if (!parsed.ok) {
    res.status(400).json({ error: parsed.error });
    return;
  }

  try {
    const { data: clip, error: clipError } = await supabase
      .from("clips")
      .select("id,status")
      .eq("id", clipId)
      .eq("status", "ready")
      .is("deleted_at", null)
      .maybeSingle();

    if (clipError) {
      req.log?.error?.({ err: clipError, clipId }, "POST /clips/:id/report clip lookup failed");
      if (isMissingRelationError(clipError)) {
        res.status(503).json({ error: UNAVAILABLE });
      } else {
        res.status(500).json({ error: "Failed to report clip" });
      }
      return;
    }
    if (!clip) {
      res.status(404).json({ error: "Clip not found" });
      return;
    }

    const { data: report, error: insertError } = await supabase
      .from("clip_reports")
      .insert({
        clip_id: clipId,
        reporter_id: userId,
        reason: parsed.value.reason,
        details: parsed.value.details,
        status: "pending",
      })
      .select("id,clip_id,reason,status,created_at")
      .single();

    if (insertError) {
      if (isUniqueViolation(insertError)) {
        res.status(409).json({ error: "You already reported this clip" });
        return;
      }
      req.log?.error?.({ err: insertError, clipId }, "POST /clips/:id/report insert failed");
      if (isMissingRelationError(insertError)) {
        res.status(503).json({ error: UNAVAILABLE });
      } else {
        res.status(500).json({ error: "Failed to report clip" });
      }
      return;
    }

    res.status(201).json({ report });
  } catch (err) {
    req.log?.error?.({ err, clipId }, "POST /clips/:id/report unexpected error");
    res.status(500).json({ error: "Failed to report clip" });
  }
});

router.get("/admin/clip-reports", requireAuth, admin, async (req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  const rawStatus = firstQueryString(req.query.status).toLowerCase() || "pending";
  if (
    rawStatus !== "all" &&
    !(CLIP_REPORT_STATUSES as readonly string[]).includes(rawStatus)
  ) {
    res.status(400).json({
      error: "status must be one of: all, pending, reviewing, resolved, dismissed",
    });
    return;
  }
  const limitRaw = Number.parseInt(firstQueryString(req.query.limit), 10);
  const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 100) : 50;

  try {
    let query = supabase
      .from("clip_reports")
      .select(CLIP_REPORT_COLS)
      .order("created_at", { ascending: false })
      .limit(limit);
    if (rawStatus !== "all") query = query.eq("status", rawStatus);
    const { data: reportRows, error } = await query;

    if (error) {
      req.log?.error?.({ err: error }, "GET /admin/clip-reports query failed");
      if (isMissingRelationError(error)) {
        res.status(503).json({ error: UNAVAILABLE });
      } else {
        res.status(500).json({ error: "Failed to load clip reports" });
      }
      return;
    }

    const rows = Array.isArray(reportRows) ? reportRows : [];
    const clipIds = Array.from(
      new Set(
        rows
          .map((row) => row?.clip_id)
          .filter((id): id is string => typeof id === "string" && id.length > 0),
      ),
    );

    const clipsById = new Map<string, Record<string, unknown>>();
    if (clipIds.length > 0) {
      const [{ data: clipRows, error: clipError }, counts] = await Promise.all([
        supabase.from("clips").select(ADMIN_CLIP_COLS).in("id", clipIds),
        countReportsByClip(clipIds),
      ]);
      if (clipError) {
        req.log?.warn?.({ err: clipError }, "GET /admin/clip-reports clip lookup failed");
      } else if (Array.isArray(clipRows)) {
        const recIds = Array.from(
          new Set(
            clipRows
              .map((row) => row?.recording_id)
              .filter((id): id is string => typeof id === "string" && id.length > 0),
          ),
        );
        const recordings = await recordingsByIds(recIds);
        for (const row of clipRows) {
          if (!row || typeof row.id !== "string") continue;
          const count = counts.get(row.id) ?? { total: 0, open: 0 };
          clipsById.set(row.id, {
            ...row,
            report_count: count.total,
            pending_report_count: count.open,
            recording:
              typeof row.recording_id === "string"
                ? recordings.get(row.recording_id) ?? null
                : null,
          });
        }
      }
    }

    const reports = rows.map((row) => ({
      ...row,
      clip: typeof row?.clip_id === "string" ? clipsById.get(row.clip_id) ?? null : null,
    }));
    res.json({ reports, total: reports.length });
  } catch (err) {
    req.log?.error?.({ err }, "GET /admin/clip-reports unexpected error");
    res.status(500).json({ error: "Failed to load clip reports" });
  }
});

router.patch("/admin/clip-reports/:id", requireAuth, admin, async (req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  const reportId = typeof req.params.id === "string" ? req.params.id.trim() : "";
  if (!isUuid(reportId)) {
    res.status(400).json({ error: "Invalid report id" });
    return;
  }
  const parsed = parseClipReportStatusUpdate(req.body);
  if (!parsed.ok) {
    res.status(400).json({ error: parsed.error });
    return;
  }

  try {
    const nowIso = new Date().toISOString();
    const { data, error } = await supabase
      .from("clip_reports")
      .update({
        status: parsed.value.status,
        admin_notes: parsed.value.adminNotes,
        reviewed_at: nowIso,
        reviewed_by: req.user!.id,
        updated_at: nowIso,
      })
      .eq("id", reportId)
      .select(CLIP_REPORT_COLS)
      .maybeSingle();

    if (error) {
      req.log?.error?.({ err: error, reportId }, "PATCH /admin/clip-reports/:id failed");
      if (isMissingRelationError(error)) {
        res.status(503).json({ error: UNAVAILABLE });
      } else {
        res.status(500).json({ error: "Failed to update clip report" });
      }
      return;
    }
    if (!data) {
      res.status(404).json({ error: "Clip report not found" });
      return;
    }
    res.json({ report: data });
  } catch (err) {
    req.log?.error?.({ err, reportId }, "PATCH /admin/clip-reports/:id unexpected error");
    res.status(500).json({ error: "Failed to update clip report" });
  }
});

router.get("/admin/clips", requireAuth, admin, async (req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  const parsed = parseClipAdminFilters(req.query as Record<string, unknown>);
  if (!parsed.ok) {
    res.status(400).json({ error: parsed.error });
    return;
  }
  const filters = parsed.value;

  try {
    let query = supabase
      .from("clips")
      .select(ADMIN_CLIP_COLS, { count: "exact" })
      .order("created_at", { ascending: false })
      .range(filters.offset, filters.offset + filters.limit - 1);
    if (filters.kind) query = query.eq("kind", filters.kind);
    if (filters.status) query = query.eq("status", filters.status);
    if (filters.hidden === "only") query = query.not("deleted_at", "is", null);
    if (filters.hidden === "visible") query = query.is("deleted_at", null);
    if (filters.q) {
      if (isUuid(filters.q)) {
        query = query.or(`performer_username.ilike.%${filters.q}%,id.eq.${filters.q}`);
      } else {
        query = query.ilike("performer_username", `%${filters.q}%`);
      }
    }

    const { data: clipRows, error, count } = await query;
    if (error) {
      req.log?.error?.({ err: error }, "GET /admin/clips query failed");
      if (isMissingRelationError(error)) {
        res.status(503).json({ error: UNAVAILABLE });
      } else {
        res.status(500).json({ error: "Failed to load clips" });
      }
      return;
    }

    const rows = Array.isArray(clipRows) ? clipRows : [];
    const clipIds = rows
      .map((row) => row?.id)
      .filter((id): id is string => typeof id === "string" && id.length > 0);
    const recIds = Array.from(
      new Set(
        rows
          .map((row) => row?.recording_id)
          .filter((id): id is string => typeof id === "string" && id.length > 0),
      ),
    );
    const [counts, recordings] = await Promise.all([
      countReportsByClip(clipIds),
      recordingsByIds(recIds),
    ]);

    const clips = rows.map((row) => {
      const count = counts.get(row.id) ?? { total: 0, open: 0 };
      return {
        ...row,
        report_count: count.total,
        pending_report_count: count.open,
        recording:
          typeof row.recording_id === "string"
            ? recordings.get(row.recording_id) ?? null
            : null,
      };
    });

    res.json({ clips, total: count ?? clips.length, limit: filters.limit, offset: filters.offset });
  } catch (err) {
    req.log?.error?.({ err }, "GET /admin/clips unexpected error");
    res.status(500).json({ error: "Failed to load clips" });
  }
});

router.patch("/admin/clips/:id", requireAuth, admin, async (req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  const clipId = typeof req.params.id === "string" ? req.params.id.trim() : "";
  if (!isUuid(clipId)) {
    res.status(400).json({ error: "Invalid clip id" });
    return;
  }
  const parsed = parseClipModerationAction(req.body);
  if (!parsed.ok) {
    res.status(400).json({ error: parsed.error });
    return;
  }

  try {
    const { data: clip, error: lookupError } = await supabase
      .from("clips")
      .select("id,status,error,deleted_at")
      .eq("id", clipId)
      .maybeSingle();

    if (lookupError) {
      req.log?.error?.({ err: lookupError, clipId }, "PATCH /admin/clips/:id lookup failed");
      if (isMissingRelationError(lookupError)) {
        res.status(503).json({ error: UNAVAILABLE });
      } else {
        res.status(500).json({ error: "Failed to moderate clip" });
      }
      return;
    }
    if (!clip) {
      res.status(404).json({ error: "Clip not found" });
      return;
    }

    const nowIso = new Date().toISOString();

    if (parsed.value.action === "hide") {
      const patch: Record<string, unknown> = {
        deleted_at: clip.deleted_at ?? nowIso,
        updated_at: nowIso,
      };
      if (clip.status === "queued" || clip.status === "processing") {
        patch.status = "failed";
        patch.error = "hidden by moderator";
      }

      const { data: updated, error: updateError } = await supabase
        .from("clips")
        .update(patch)
        .eq("id", clipId)
        .select(ADMIN_CLIP_COLS)
        .maybeSingle();
      if (updateError) {
        req.log?.error?.({ err: updateError, clipId }, "PATCH /admin/clips/:id hide failed");
        res.status(500).json({ error: "Failed to hide clip" });
        return;
      }
      if (!updated) {
        res.status(404).json({ error: "Clip not found" });
        return;
      }

      const { error: jobError } = await supabase
        .from("clip_jobs")
        .delete()
        .eq("clip_id", clipId);
      if (jobError) {
        req.log?.warn?.({ err: jobError, clipId }, "PATCH /admin/clips/:id job cleanup failed");
      }

      // Resolve any open reports for this clip. If migration 040 has not been
      // applied yet, hiding the clip itself should still succeed.
      const { error: reportsError } = await supabase
        .from("clip_reports")
        .update({
          status: "resolved",
          admin_notes: parsed.value.note ?? "Clip hidden by moderator",
          reviewed_at: nowIso,
          reviewed_by: req.user!.id,
          updated_at: nowIso,
        })
        .eq("clip_id", clipId)
        .in("status", ["pending", "reviewing"]);
      if (reportsError && !isMissingRelationError(reportsError)) {
        req.log?.warn?.({ err: reportsError, clipId }, "PATCH /admin/clips/:id report resolve failed");
      }

      res.json({ ok: true, clip: updated });
      return;
    }

    // Restore. A clip hidden while queued/processing was marked failed with
    // error "hidden by moderator"; requeue it after clearing deleted_at.
    const needsRequeue =
      clip.status === "failed" && clip.error === "hidden by moderator";

    if (needsRequeue) {
      const { error: jobError } = await supabase.from("clip_jobs").upsert(
        {
          clip_id: clipId,
          status: "queued",
          attempts: 0,
          max_attempts: 3,
          available_at: nowIso,
          locked_at: null,
          locked_by: null,
          error: null,
          updated_at: nowIso,
        },
        { onConflict: "clip_id" },
      );
      if (jobError) {
        req.log?.error?.({ err: jobError, clipId }, "PATCH /admin/clips/:id requeue job failed");
        res.status(500).json({ error: "Failed to requeue clip job" });
        return;
      }
    }

    const patch: Record<string, unknown> = {
      deleted_at: null,
      updated_at: nowIso,
    };
    if (needsRequeue) {
      patch.status = "queued";
      patch.error = null;
    }

    const { data: updated, error: updateError } = await supabase
      .from("clips")
      .update(patch)
      .eq("id", clipId)
      .select(ADMIN_CLIP_COLS)
      .maybeSingle();
    if (updateError) {
      req.log?.error?.({ err: updateError, clipId }, "PATCH /admin/clips/:id restore failed");
      if (needsRequeue) {
        await supabase.from("clip_jobs").delete().eq("clip_id", clipId);
      }
      res.status(500).json({ error: "Failed to restore clip" });
      return;
    }
    if (!updated) {
      res.status(404).json({ error: "Clip not found" });
      return;
    }

    res.json({ ok: true, clip: updated });
  } catch (err) {
    req.log?.error?.({ err, clipId }, "PATCH /admin/clips/:id unexpected error");
    res.status(500).json({ error: "Failed to moderate clip" });
  }
});

export default router;
