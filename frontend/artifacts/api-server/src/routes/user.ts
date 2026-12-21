import { Router } from "express";
import { requireAuth } from "../middleware/auth.js";
import { createAuthClient, supabase } from "../lib/supabase.js";
import { rateLimit } from "../middleware/rate-limit.js";
import { normalizeLoginUsername } from "../lib/username-auth.js";
import { NOTIFICATION_TYPES } from "../lib/notification-types.js";
import {
  readNotificationPrefs,
  saveNotificationPrefs,
  readSoundPrefs,
  saveSoundPrefs,
} from "../lib/notification-prefs.js";

const router = Router();

// ─── Public: username sign-in without exposing account email addresses ───────

router.post(
  "/user/username-login",
  rateLimit({ bucket: "search", limit: 8, burstLimit: 4 }),
  async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const username = normalizeLoginUsername(req.body?.username);
    const password = typeof req.body?.password === "string" ? req.body.password : "";

    // Return the same public response for unknown usernames and wrong passwords.
    // This prevents the login helper from becoming an account-enumeration API.
    if (!username || password.length < 1 || password.length > 1024) {
      res.status(401).json({ error: "Invalid username or password" });
      return;
    }

    try {
      const { data: profile, error: profileError } = await supabase
        .from("user_profiles")
        .select("user_id,email")
        .eq("username", username)
        .maybeSingle();

      if (profileError) {
        req.log?.error?.({ err: profileError }, "Username sign-in profile lookup failed");
        res.status(503).json({ error: "Sign-in service temporarily unavailable" });
        return;
      }
      if (!profile?.email || !profile.user_id) {
        res.status(401).json({ error: "Invalid username or password" });
        return;
      }

      const auth = createAuthClient();
      const { data, error } = await auth.auth.signInWithPassword({
        email: profile.email,
        password,
      });

      if (error || !data.session || data.user?.id !== profile.user_id) {
        if (error && (error.status ?? 0) >= 500) {
          req.log?.error?.({ status: error.status }, "Username sign-in provider unavailable");
          res.status(503).json({ error: "Sign-in service temporarily unavailable" });
          return;
        }
        res.status(401).json({ error: "Invalid username or password" });
        return;
      }

      // The browser SDK stores and refreshes these tokens after setSession().
      // Never send the resolved email address back to the browser.
      res.json({
        session: {
          access_token: data.session.access_token,
          refresh_token: data.session.refresh_token,
        },
      });
    } catch (err) {
      req.log?.error?.({ err }, "POST /user/username-login unexpected error");
      res.status(503).json({ error: "Sign-in service temporarily unavailable" });
    }
  },
);

router.use("/user", requireAuth);

// ─── Public Playlists / Collections ─────────────────────────────────────────

router.get("/playlists", async (req, res) => {
  try {
    const { data: cols, error } = await supabase
      .from("user_collections")
      .select("id, user_id, name, description, created_at, updated_at")
      .order("created_at", { ascending: false })
      .limit(100);

    if (error) {
      req.log?.error?.({ err: error }, "Supabase error fetching public playlists");
      res.status(500).json({ error: "Internal server error" });
      return;
    }

    const userIds = Array.from(new Set((cols ?? []).map((c) => c.user_id)));
    const { data: profiles } = userIds.length > 0
      ? await supabase
          .from("user_profiles")
          .select("user_id, display_name, avatar_url, username")
          .in("user_id", userIds)
      : { data: [] };

    const profileMap = new Map((profiles ?? []).map((p) => [p.user_id, p]));

    const colsWithItems = await Promise.all(
      (cols ?? []).map(async (col) => {
        const { data: items, count } = await supabase
          .from("user_collection_items")
          .select("recording_id, metadata, added_at, position", { count: "exact", head: false })
          .eq("collection_id", col.id)
          .order("position", { ascending: true, nullsFirst: false })
          .order("added_at", { ascending: false })
          .limit(4);
        return { col, items: items ?? [], count: count ?? items?.length ?? 0 };
      })
    );

    const allRecIds = Array.from(
      new Set(colsWithItems.flatMap((c) => c.items.map((it) => it.recording_id)).filter(Boolean))
    );

    const [recRes, prevRes] = allRecIds.length > 0
      ? await Promise.all([
          supabase
            .from("recordings")
            .select("id, thumbnail_url, thumbnail_mirrors, preview_url, preview_mirrors")
            .in("id", allRecIds),
          supabase
            .from("preview_images")
            .select("recording_id, thumbnail_mirrors, preview_mirrors")
            .in("recording_id", allRecIds),
        ])
      : [{ data: [] }, { data: [] }];

    const recMap = new Map<string, any>((recRes.data ?? []).map((r) => [r.id, { ...r }]));
    for (const prev of prevRes.data ?? []) {
      if (!prev?.recording_id) continue;
      const existing = recMap.get(prev.recording_id) ?? { id: prev.recording_id };
      if (prev.thumbnail_mirrors) {
        existing.thumbnail_mirrors = { ...(existing.thumbnail_mirrors || {}), ...prev.thumbnail_mirrors };
      }
      if (prev.preview_mirrors) {
        existing.preview_mirrors = { ...(existing.preview_mirrors || {}), ...prev.preview_mirrors };
      }
      recMap.set(prev.recording_id, existing);
    }

    const enriched = colsWithItems.map(({ col, items, count }) => {
      const enrichedItems = items.map((item) => {
        const rec = recMap.get(item.recording_id);
        if (!rec) return item;
        try {
          const parsed = typeof item.metadata === "string" ? JSON.parse(item.metadata) : (item.metadata || {});
          if (rec.thumbnail_url) parsed.thumbnail_url = rec.thumbnail_url;
          if (rec.thumbnail_mirrors) parsed.thumbnail_mirrors = rec.thumbnail_mirrors;
          if (rec.preview_url) parsed.preview_url = rec.preview_url;
          if (rec.preview_mirrors) parsed.preview_mirrors = rec.preview_mirrors;
          return { ...item, metadata: JSON.stringify(parsed) };
        } catch {
          return item;
        }
      });

      const profile = profileMap.get(col.user_id);
      return {
        ...col,
        item_count: count,
        items: enrichedItems,
        author: profile
          ? {
              display_name: profile.display_name,
              avatar_url: profile.avatar_url,
              username: profile.username,
            }
          : null,
      };
    });

    res.json(enriched);
  } catch (err) {
    req.log?.error?.({ err }, "GET /playlists unexpected error");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/playlists/:id", async (req, res) => {
  try {
    const { data: col, error } = await supabase
      .from("user_collections")
      .select("id, user_id, name, description, created_at, updated_at")
      .eq("id", req.params.id)
      .maybeSingle();

    if (error || !col) {
      res.status(404).json({ error: "Playlist not found" });
      return;
    }

    const { data: profile } = await supabase
      .from("user_profiles")
      .select("user_id, display_name, avatar_url, username")
      .eq("user_id", col.user_id)
      .maybeSingle();

    const { count } = await supabase
      .from("user_collection_items")
      .select("recording_id", { count: "exact", head: true })
      .eq("collection_id", col.id);

    res.json({
      ...col,
      item_count: count ?? 0,
      author: profile
        ? {
            display_name: profile.display_name,
            avatar_url: profile.avatar_url,
            username: profile.username,
          }
        : null,
    });
  } catch (err) {
    req.log?.error?.({ err }, "GET /playlists/:id unexpected error");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/playlists/:id/items", async (req, res) => {
  try {
    const { data: items, error } = await supabase
      .from("user_collection_items")
      .select("recording_id, metadata, added_at, position")
      .eq("collection_id", req.params.id)
      .order("position", { ascending: true, nullsFirst: false })
      .order("added_at", { ascending: false });

    if (error) {
      req.log?.error?.({ err: error }, "Supabase error fetching playlist items");
      res.status(500).json({ error: "Internal server error" });
      return;
    }

    if (!items || items.length === 0) {
      res.json([]);
      return;
    }

    const recIds = Array.from(new Set(items.map((it) => it.recording_id).filter(Boolean)));
    const [recRes, prevRes] = recIds.length > 0
      ? await Promise.all([
          supabase
            .from("recordings")
            .select("id, thumbnail_url, thumbnail_mirrors, preview_url, preview_mirrors")
            .in("id", recIds),
          supabase
            .from("preview_images")
            .select("recording_id, thumbnail_mirrors, preview_mirrors")
            .in("recording_id", recIds),
        ])
      : [{ data: [] }, { data: [] }];

    const recMap = new Map<string, any>((recRes.data ?? []).map((r) => [r.id, { ...r }]));
    for (const prev of prevRes.data ?? []) {
      if (!prev?.recording_id) continue;
      const existing = recMap.get(prev.recording_id) ?? { id: prev.recording_id };
      if (prev.thumbnail_mirrors) {
        existing.thumbnail_mirrors = { ...(existing.thumbnail_mirrors || {}), ...prev.thumbnail_mirrors };
      }
      if (prev.preview_mirrors) {
        existing.preview_mirrors = { ...(existing.preview_mirrors || {}), ...prev.preview_mirrors };
      }
      recMap.set(prev.recording_id, existing);
    }

    const enriched = items.map((item) => {
      const rec = recMap.get(item.recording_id);
      if (!rec) return item;
      try {
        const parsed = typeof item.metadata === "string" ? JSON.parse(item.metadata) : (item.metadata || {});
        if (rec.thumbnail_url) parsed.thumbnail_url = rec.thumbnail_url;
        if (rec.thumbnail_mirrors) parsed.thumbnail_mirrors = rec.thumbnail_mirrors;
        if (rec.preview_url) parsed.preview_url = rec.preview_url;
        if (rec.preview_mirrors) parsed.preview_mirrors = rec.preview_mirrors;
        return { ...item, metadata: JSON.stringify(parsed) };
      } catch {
        return item;
      }
    });

    res.json(enriched);
  } catch (err) {
    req.log?.error?.({ err }, "GET /playlists/:id/items unexpected error");
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── Profile ─────────────────────────────────────────────────────────────────

router.get("/user/profile", async (req, res) => {
  try {
    const userId = req.user!.id;
    const { data, error } = await req.supabase!
      .from("user_profiles")
      .select("user_id, display_name, avatar_url, bio, created_at, updated_at, username, email")
      .eq("user_id", userId)
      .single();

    if (error && error.code !== "PGRST116") {
      req.log.error({ err: error }, "Supabase error fetching user profile");
      res.status(500).json({ error: "Internal server error" });
      return;
    }

    if (!data) {
      const meta = req.user!.user_metadata as Record<string, unknown> | undefined;
      const name = (meta?.username as string) ?? req.user!.email?.split("@")[0] ?? "User";
      const { data: created, error: insertError } = await req.supabase!
        .from("user_profiles")
        .insert({ user_id: userId, display_name: name, email: req.user!.email, username: meta?.username as string | undefined })
        .select("user_id, display_name, avatar_url, bio, created_at, updated_at, username, email")
        .single();

      if (insertError) {
        req.log.error({ err: insertError }, "Supabase error creating user profile");
        res.status(500).json({ error: "Internal server error" });
        return;
      }
      res.json(created ?? { user_id: userId, display_name: name });
      return;
    }

    res.json(data);
  } catch (err) {
    req.log.error({ err }, "GET /user/profile unexpected error");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.put("/user/profile", async (req, res) => {
  try {
    const userId = req.user!.id;
    const { display_name, avatar_url, bio, username } = req.body as {
      display_name?: string;
      avatar_url?: string;
      bio?: string;
      username?: string;
    };

    // Validate avatar_url scheme and length (prevent XSS / javascript: / data: protocols and DoS)
    if (avatar_url !== undefined && avatar_url !== null && avatar_url !== "") {
      if (typeof avatar_url !== "string" || avatar_url.length > 2048 || !/^https?:\/\//i.test(avatar_url.trim())) {
        res.status(400).json({ error: "avatar_url must be a valid http(s) URL" });
        return;
      }
    }

    // Validate username format and length
    if (username !== undefined && username !== null && username.trim() !== "") {
      const trimmedUser = username.trim();
      if (!/^[a-zA-Z0-9_-]{3,30}$/.test(trimmedUser)) {
        res.status(400).json({ error: "username must be 3-30 characters (letters, numbers, underscores, or hyphens)" });
        return;
      }
    }

    const updates: { updated_at: string; display_name?: string; avatar_url?: string; bio?: string; username?: string; email?: string } = { updated_at: new Date().toISOString() };
    if (display_name !== undefined && typeof display_name === "string") updates.display_name = display_name.trim().slice(0, 100);
    if (avatar_url !== undefined && typeof avatar_url === "string") updates.avatar_url = avatar_url.trim() || undefined;
    if (bio !== undefined && typeof bio === "string") updates.bio = bio.trim().slice(0, 1000);
    if (username != null && typeof username === "string" && username.trim() !== "") updates.username = username.trim().toLowerCase();
    // Keep the account email in the server-side profile for username sign-in lookup.
    if (req.user!.email) updates.email = req.user!.email;

    const { data, error } = await req.supabase!
      .from("user_profiles")
      .upsert({ user_id: userId, ...updates })
      .select("user_id, display_name, avatar_url, bio, created_at, updated_at, username, email")
      .single();

    if (error) {
      req.log.error({ err: error }, "Supabase error updating user profile");
      res.status(500).json({ error: "Internal server error" });
      return;
    }
    res.json(data);
  } catch (err) {
    req.log.error({ err }, "PUT /user/profile unexpected error");
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── Role ─────────────────────────────────────────────────────────────────────

router.get("/user/role", async (req, res) => {
  try {
    const userId = req.user!.id;
    const { data, error } = await supabase
      .from("user_roles")
      .select("role")
      .eq("user_id", userId)
      .maybeSingle();

    const role = (data?.role as string | undefined) ?? "user";
    res.json({
      role: role === "admin" || role === "moderator" || role === "user" ? role : "user",
    });
    if (error) req.log.error({ err: error }, "GET /user/role supabase error");
  } catch (err) {
    req.log.error({ err }, "GET /user/role unexpected error");
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── Saved Videos ─────────────────────────────────────────────────────────────

router.get("/user/saved", async (req, res) => {
  try {
    const userId = req.user!.id;
    const { data, error } = await req.supabase!
      .from("saved_videos")
      .select("recording_id, metadata, saved_at")
      .eq("user_id", userId)
      .order("saved_at", { ascending: false });

    if (error) {
      req.log.error({ err: error }, "Supabase error fetching saved videos");
      res.status(500).json({ error: "Internal server error" });
      return;
    }
    res.json(data ?? []);
  } catch (err) {
    req.log.error({ err }, "GET /user/saved unexpected error");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/user/saved", async (req, res) => {
  try {
    const userId = req.user!.id;
    const { recording_id, metadata } = req.body as { recording_id: string; metadata?: string };
    if (!recording_id) { res.status(400).json({ error: "recording_id required" }); return; }

    const { error } = await req.supabase!.from("saved_videos").upsert(
      { user_id: userId, recording_id, metadata: metadata ?? null },
      { onConflict: "user_id, recording_id" },
    );

    if (error) {
      req.log.error({ err: error }, "Supabase error saving video");
      res.status(500).json({ error: "Internal server error" });
      return;
    }
    res.status(201).json({ ok: true });
  } catch (err) {
    req.log.error({ err }, "POST /user/saved unexpected error");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.delete("/user/saved/:recordingId", async (req, res) => {
  try {
    const userId = req.user!.id;
    const { error } = await req.supabase!
      .from("saved_videos")
      .delete()
      .eq("user_id", userId)
      .eq("recording_id", req.params.recordingId);

    if (error) {
      req.log.error({ err: error }, "Supabase error deleting saved video");
      res.status(500).json({ error: "Internal server error" });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    req.log.error({ err }, "DELETE /user/saved/:recordingId unexpected error");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.delete("/user/saved", async (req, res) => {
  try {
    const userId = req.user!.id;
    const { error } = await req.supabase!
      .from("saved_videos")
      .delete()
      .eq("user_id", userId);

    if (error) {
      req.log.error({ err: error }, "Supabase error clearing saved videos");
      res.status(500).json({ error: "Internal server error" });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    req.log.error({ err }, "DELETE /user/saved unexpected error");
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── Watch History ────────────────────────────────────────────────────────────

router.get("/user/history", async (req, res) => {
  try {
    const userId = req.user!.id;
    const { data, error } = await req.supabase!
      .from("watch_history")
      .select("recording_id, metadata, watched_at")
      .eq("user_id", userId)
      .order("watched_at", { ascending: false })
      .limit(200);

    if (error) {
      req.log.error({ err: error }, "Supabase error fetching watch history");
      res.status(500).json({ error: "Internal server error" });
      return;
    }
    res.json(data ?? []);
  } catch (err) {
    req.log.error({ err }, "GET /user/history unexpected error");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/user/history", async (req, res) => {
  try {
    const userId = req.user!.id;
    const { recording_id, metadata, progress, last_position_ms, total_watch_ms } = req.body as {
      recording_id: string;
      metadata?: string;
      progress?: number;
      last_position_ms?: number;
      total_watch_ms?: number;
    };
    if (!recording_id) { res.status(400).json({ error: "recording_id required" }); return; }

    const update: Record<string, unknown> = {
      user_id: userId,
      recording_id,
      metadata: metadata ?? null,
      watched_at: new Date().toISOString(),
    };
    if (progress !== undefined) update.progress = Math.min(100, Math.max(0, Math.round(progress)));
    if (last_position_ms !== undefined) update.last_position_ms = Math.max(0, Math.round(last_position_ms));
    if (total_watch_ms !== undefined) update.total_watch_ms = Math.max(0, Math.round(total_watch_ms));

    const { error } = await req.supabase!.from("watch_history").upsert(
      update,
      { onConflict: "user_id, recording_id" },
    );

    if (error) {
      req.log.error({ err: error }, "Supabase error adding watch history");
      res.status(500).json({ error: "Internal server error" });
      return;
    }
    res.status(201).json({ ok: true });
  } catch (err) {
    req.log.error({ err }, "POST /user/history unexpected error");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.delete("/user/history", async (req, res) => {
  try {
    const userId = req.user!.id;
    const { error } = await req.supabase!
      .from("watch_history")
      .delete()
      .eq("user_id", userId);

    if (error) {
      req.log.error({ err: error }, "Supabase error clearing watch history");
      res.status(500).json({ error: "Internal server error" });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    req.log.error({ err }, "DELETE /user/history unexpected error");
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── Continue Watching ──────────────────────────────────────────────────────
// Returns unfinished videos (progress > 0 and < 100), sorted by most recent.
router.get("/user/history/continue", async (req, res) => {
  try {
    const userId = req.user!.id;
    const limit = Math.min(20, Math.max(1, parseInt(req.query.limit as string) || 12));

    const { data, error } = await req.supabase!
      .from("watch_history")
      .select("recording_id, metadata, watched_at, progress, last_position_ms, total_watch_ms")
      .eq("user_id", userId)
      .gt("progress", 0)
      .lt("progress", 100)
      .order("watched_at", { ascending: false })
      .limit(limit);

    if (error) {
      req.log.error({ err: error }, "Supabase error fetching continue watching");
      res.status(500).json({ error: "Internal server error" });
      return;
    }
    res.json(data ?? []);
  } catch (err) {
    req.log.error({ err }, "GET /user/history/continue unexpected error");
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── Watch Stats ─────────────────────────────────────────────────────────────
// Returns aggregated watch statistics for the authenticated user.
router.get("/user/history/stats", async (req, res) => {
  try {
    const userId = req.user!.id;

    // Fast path: aggregate this user's history in Postgres rather than
    // transferring an unbounded set of rows to the serverless API.
    const { data: aggregate, error: aggregateError } = await req.supabase!.rpc(
      "get_user_history_stats",
      { p_user_id: userId },
    );
    const statsRow = Array.isArray(aggregate)
      ? aggregate[0] as Record<string, unknown> | undefined
      : undefined;

    if (!aggregateError && statsRow) {
      res.json({
        totalWatchMs: Number(statsRow.total_watch_ms ?? 0),
        totalVideos: Number(statsRow.total_videos ?? 0),
        completedVideos: Number(statsRow.completed_videos ?? 0),
        avgProgress: Number(statsRow.avg_progress ?? 0),
        topPerformers: statsRow.top_performers ?? [],
        dayBuckets: statsRow.day_buckets ?? [0, 0, 0, 0, 0, 0, 0],
        hourBuckets: statsRow.hour_buckets ?? Array(24).fill(0),
      });
      return;
    }

    if (aggregateError) {
      const code = (aggregateError as { code?: string }).code;
      const message = (aggregateError as { message?: string }).message ?? "";
      const canFallback =
        code === "PGRST202" ||
        code === "42501" ||
        /function.*not.*found|Could not find the function|permission denied/i.test(message);
      if (!canFallback) {
        req.log.error({ err: aggregateError }, "Supabase error aggregating watch history stats");
        res.status(500).json({ error: "Internal server error" });
        return;
      }
      req.log.warn({ code }, "get_user_history_stats RPC unavailable; using compatibility fallback");
    }

    // Compatibility fallback for databases before migration 020.
    const { data, error } = await req.supabase!
      .from("watch_history")
      .select("recording_id, progress, total_watch_ms, metadata, watched_at")
      .eq("user_id", userId);

    if (error) {
      req.log.error({ err: error }, "Supabase error fetching watch stats");
      res.status(500).json({ error: "Internal server error" });
      return;
    }

    const items = data ?? [];
    const totalWatchMs = items.reduce((sum, i) => sum + (i.total_watch_ms ?? 0), 0);
    const totalVideos = items.length;
    const completedVideos = items.filter((i) => (i.progress ?? 0) >= 100).length;
    const avgProgress = totalVideos > 0 ? Math.round(items.reduce((s, i) => s + (i.progress ?? 0), 0) / totalVideos) : 0;

    // Per-performer stats
    const performerMap = new Map<string, { count: number; watchMs: number; username: string }>();
    for (const item of items) {
      try {
        const meta = item.metadata ? JSON.parse(item.metadata) : null;
        const username = meta?.username ?? "unknown";
        const existing = performerMap.get(username) ?? { count: 0, watchMs: 0, username };
        existing.count++;
        existing.watchMs += item.total_watch_ms ?? 0;
        performerMap.set(username, existing);
      } catch { /* skip malformed metadata */ }
    }
    const topPerformers = [...performerMap.values()]
      .sort((a, b) => b.count - a.count)
      .slice(0, 10);

    // Watch by day of week (last 30 days)
    const thirtyDaysAgo = Date.now() - 30 * 24 * 60 * 60 * 1000;
    const dayBuckets = [0, 0, 0, 0, 0, 0, 0]; // Sun-Sat
    for (const item of items) {
      const t = new Date(item.watched_at).getTime();
      if (t < thirtyDaysAgo) continue;
      const day = new Date(item.watched_at).getDay();
      dayBuckets[day] += item.total_watch_ms ?? 0;
    }

    // Watch by hour of day (last 30 days)
    const hourBuckets = new Array(24).fill(0);
    for (const item of items) {
      const t = new Date(item.watched_at).getTime();
      if (t < thirtyDaysAgo) continue;
      const hour = new Date(item.watched_at).getHours();
      hourBuckets[hour] += item.total_watch_ms ?? 0;
    }

    res.json({
      totalWatchMs,
      totalVideos,
      completedVideos,
      avgProgress,
      topPerformers,
      dayBuckets,
      hourBuckets,
    });
  } catch (err) {
    req.log.error({ err }, "GET /user/history/stats unexpected error");
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── Watch Later ──────────────────────────────────────────────────────────────

router.get("/user/watch-later", async (req, res) => {
  try {
    const userId = req.user!.id;
    const { data, error } = await req.supabase!
      .from("watch_later_items")
      .select("recording_id, metadata, added_at")
      .eq("user_id", userId)
      .order("added_at", { ascending: true });

    if (error) {
      req.log.error({ err: error }, "Supabase error fetching watch later");
      res.status(500).json({ error: "Internal server error" });
      return;
    }
    res.json(data ?? []);
  } catch (err) {
    req.log.error({ err }, "GET /user/watch-later unexpected error");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/user/watch-later", async (req, res) => {
  try {
    const userId = req.user!.id;
    const { recording_id, metadata } = req.body as { recording_id: string; metadata?: string };
    if (!recording_id) { res.status(400).json({ error: "recording_id required" }); return; }

    const { error } = await req.supabase!.from("watch_later_items").upsert(
      { user_id: userId, recording_id, metadata: metadata ?? null, added_at: new Date().toISOString() },
      { onConflict: "user_id, recording_id", ignoreDuplicates: true },
    );

    if (error) {
      req.log.error({ err: error }, "Supabase error adding watch later");
      res.status(500).json({ error: "Internal server error" });
      return;
    }
    res.status(201).json({ ok: true });
  } catch (err) {
    req.log.error({ err }, "POST /user/watch-later unexpected error");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.delete("/user/watch-later/:recordingId", async (req, res) => {
  try {
    const userId = req.user!.id;
    const { error } = await req.supabase!
      .from("watch_later_items")
      .delete()
      .eq("user_id", userId)
      .eq("recording_id", req.params.recordingId);

    if (error) {
      req.log.error({ err: error }, "Supabase error deleting watch later item");
      res.status(500).json({ error: "Internal server error" });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    req.log.error({ err }, "DELETE /user/watch-later/:recordingId unexpected error");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.delete("/user/watch-later", async (req, res) => {
  try {
    const userId = req.user!.id;
    const { error } = await req.supabase!
      .from("watch_later_items")
      .delete()
      .eq("user_id", userId);

    if (error) {
      req.log.error({ err: error }, "Supabase error clearing watch later");
      res.status(500).json({ error: "Internal server error" });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    req.log.error({ err }, "DELETE /user/watch-later unexpected error");
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── Collections ──────────────────────────────────────────────────────────────

router.get("/user/collections", async (req, res) => {
  try {
    const userId = req.user!.id;
    const { data: cols, error } = await req.supabase!
      .from("user_collections")
      .select("id, name, description, created_at, updated_at")
      .eq("user_id", userId)
      .order("created_at", { ascending: false });

    if (error) {
      req.log.error({ err: error }, "Supabase error fetching collections");
      res.status(500).json({ error: "Internal server error" });
      return;
    }

    // Enrich with item count and first item metadata
    const enriched = await Promise.all(
      (cols ?? []).map(async (col) => {
        const { data: items, count, error: itemsError } = await req.supabase!
          .from("user_collection_items")
          .select("metadata", { count: "exact", head: false })
          .eq("collection_id", col.id)
          .order("added_at", { ascending: true });

        interface CollectionItem {
          metadata: string | null;
        }
        const collectionItems = (items ?? []) as CollectionItem[];
        return {
          ...col,
          item_count: count ?? items?.length ?? 0,
          first_item_metadata: collectionItems[0]?.metadata ?? null,
        };
      }),
    );

    res.json(enriched);
  } catch (err) {
    req.log.error({ err }, "GET /user/collections unexpected error");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/user/collections", async (req, res) => {
  try {
    const userId = req.user!.id;
    const { name, description } = req.body as { name: string; description?: string };
    if (!name?.trim()) { res.status(400).json({ error: "name required" }); return; }

    const id = crypto.randomUUID();
    const { data, error } = await req.supabase!
      .from("user_collections")
      .insert({ id, user_id: userId, name: name.trim(), description: description ?? null })
      .select("id, name, description, created_at, updated_at")
      .single();

    if (error) {
      req.log.error({ err: error }, "Supabase error creating collection");
      res.status(500).json({ error: "Internal server error" });
      return;
    }
    res.status(201).json(data);
  } catch (err) {
    req.log.error({ err }, "POST /user/collections unexpected error");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.put("/user/collections/:id", async (req, res) => {
  try {
    const userId = req.user!.id;
    const { name, description } = req.body as { name?: string; description?: string };

    const updates: { updated_at: string; name?: string; description?: string } = { updated_at: new Date().toISOString() };
    if (name !== undefined) updates.name = name;
    if (description !== undefined) updates.description = description;

    const { data, error } = await req.supabase!
      .from("user_collections")
      .update(updates)
      .eq("id", req.params.id)
      .eq("user_id", userId)
      .select("id, name, description, created_at, updated_at")
      .single();

    if (error) {
      if (error.code === "PGRST116") {
        res.status(404).json({ error: "Not found" });
        return;
      }
      req.log.error({ err: error }, "Supabase error updating collection");
      res.status(500).json({ error: "Internal server error" });
      return;
    }
    res.json(data);
  } catch (err) {
    req.log.error({ err }, "PUT /user/collections/:id unexpected error");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.delete("/user/collections/:id", async (req, res) => {
  try {
    const userId = req.user!.id;
    // Delete collection items first (cascade should handle this, but be explicit)
    await req.supabase!.from("user_collection_items").delete().eq("collection_id", req.params.id);

    const { error } = await req.supabase!
      .from("user_collections")
      .delete()
      .eq("id", req.params.id)
      .eq("user_id", userId);

    if (error) {
      req.log.error({ err: error }, "Supabase error deleting collection");
      res.status(500).json({ error: "Internal server error" });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    req.log.error({ err }, "DELETE /user/collections/:id unexpected error");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/user/collections/:id/items", async (req, res) => {
  try {
    const userId = req.user!.id;
    // Verify ownership
    const { data: col, error: colError } = await req.supabase!
      .from("user_collections")
      .select("id")
      .eq("id", req.params.id)
      .eq("user_id", userId)
      .single();

    if (colError || !col) {
      res.status(404).json({ error: "Not found" });
      return;
    }

    const { data: items, error } = await req.supabase!
      .from("user_collection_items")
      .select("recording_id, metadata, added_at, position")
      .eq("collection_id", req.params.id)
      // Stable, user-controlled playlist order (migration 013): position is
      // 0-based and dense for rows this codebase writes. NULLs (legacy rows
      // pre-migration, or direct DB inserts) sort last, newest first.
      .order("position", { ascending: true, nullsFirst: false })
      .order("added_at", { ascending: false });

    if (error) {
      req.log.error({ err: error }, "Supabase error fetching collection items");
      res.status(500).json({ error: "Internal server error" });
      return;
    }
    res.json(items ?? []);
  } catch (err) {
    req.log.error({ err }, "GET /user/collections/:id/items unexpected error");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/user/collections/:id/items", async (req, res) => {
  try {
    const userId = req.user!.id;
    const { recording_id, metadata } = req.body as { recording_id: string; metadata?: string };
    if (!recording_id) { res.status(400).json({ error: "recording_id required" }); return; }

    // Verify ownership
    const { data: col, error: colError } = await req.supabase!
      .from("user_collections")
      .select("id")
      .eq("id", req.params.id)
      .eq("user_id", userId)
      .single();

    if (colError || !col) {
      res.status(404).json({ error: "Not found" });
      return;
    }

    // Check if the item is already in this collection first to avoid relying on ON CONFLICT
    // constraint inference specifications (which fail with 42P10 if DB constraint 014 is missing).
    const { data: existing, error: lookupError } = await req.supabase!
      .from("user_collection_items")
      .select("id")
      .eq("collection_id", req.params.id)
      .eq("recording_id", recording_id)
      .limit(1)
      .maybeSingle();

    if (lookupError) {
      req.log.error({ err: lookupError }, "Supabase error checking existing collection item");
      res.status(500).json({ error: "Internal server error" });
      return;
    }

    if (existing) {
      res.status(200).json({ ok: true, alreadyExists: true });
      return;
    }

    const item = { collection_id: req.params.id, recording_id, metadata: metadata ?? null };
    const { error: insertError } = await req.supabase!.from("user_collection_items").insert(item);

    if (insertError) {
      // 23505 = unique_violation (if inserted concurrently)
      if ((insertError as { code?: string }).code === "23505") {
        res.status(200).json({ ok: true, alreadyExists: true });
        return;
      }
      req.log.error({ err: insertError }, "Supabase error inserting collection item");
      res.status(500).json({ error: "Internal server error" });
      return;
    }

    // Touch updated_at on the parent collection
    await req.supabase!
      .from("user_collections")
      .update({ updated_at: new Date().toISOString() })
      .eq("id", req.params.id);

    res.status(201).json({ ok: true });
  } catch (err) {
    req.log.error({ err }, "POST /user/collections/:id/items unexpected error");
    res.status(500).json({ error: "Internal server error" });
  }
});

// Reorder a collection's items. Payload is the FULL ordered list of
// recording ids — the DB RPC (migration 013) renumbers them atomically by
// array index, so a client can never persist a torn order.
router.put("/user/collections/:id/items/reorder", async (req, res) => {
  try {
    const userId = req.user!.id;
    const { recording_ids } = req.body as { recording_ids?: string[] };
    if (!Array.isArray(recording_ids) || recording_ids.length === 0) {
      res.status(400).json({ error: "recording_ids (non-empty array) required" });
      return;
    }
    if (recording_ids.length > 1000) {
      res.status(400).json({ error: "too many items" });
      return;
    }
    if (recording_ids.some((id) => typeof id !== "string" || !id)) {
      res.status(400).json({ error: "recording_ids must be non-empty strings" });
      return;
    }

    // Ownership check first so a wrong collection id 403s instead of
    // surfacing the RPC's internal error.
    const { data: col, error: colError } = await req.supabase!
      .from("user_collections")
      .select("id")
      .eq("id", req.params.id)
      .eq("user_id", userId)
      .single();
    if (colError || !col) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }

    const { data, error } = await req.supabase!
      .rpc("reorder_collection_items", {
        p_collection_id: req.params.id,
        p_recording_ids: recording_ids,
      });
    if (error) {
      req.log.error({ err: error }, "Supabase error reordering collection items");
      res.status(500).json({ error: "Internal server error" });
      return;
    }
    res.json({ ok: true, updated: data ?? 0 });
  } catch (err) {
    req.log.error({ err }, "PUT /user/collections/:id/items/reorder unexpected error");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.delete("/user/collections/:id/items/:recordingId", async (req, res) => {
  try {
    const userId = req.user!.id;
    // Verify collection ownership
    const { data: col, error: colError } = await req.supabase!
      .from("user_collections")
      .select("id")
      .eq("id", req.params.id)
      .eq("user_id", userId)
      .single();

    if (colError || !col) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }

    const { error } = await req.supabase!
      .from("user_collection_items")
      .delete()
      .eq("collection_id", req.params.id)
      .eq("recording_id", req.params.recordingId);

    if (error) {
      req.log.error({ err: error }, "Supabase error deleting collection item");
      res.status(500).json({ error: "Internal server error" });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    req.log.error({ err }, "DELETE /user/collections/:id/items/:recordingId unexpected error");
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── Performer Follows ────────────────────────────────────────────────────────

router.get("/user/follows", async (req, res) => {
  try {
    const userId = req.user!.id;
    const { data, error } = await req.supabase!
      .from("performer_follows")
      .select("performer_username, followed_at")
      .eq("user_id", userId)
      .order("followed_at", { ascending: false });

    if (error) {
      req.log.error({ err: error }, "Supabase error fetching follows");
      res.status(500).json({ error: "Internal server error" });
      return;
    }
    res.json(data ?? []);
  } catch (err) {
    req.log.error({ err }, "GET /user/follows unexpected error");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/user/follows", async (req, res) => {
  try {
    const userId = req.user!.id;
    const { performer_username } = req.body as { performer_username: string };
    if (!performer_username) { res.status(400).json({ error: "performer_username required" }); return; }

    const { error } = await req.supabase!.from("performer_follows").upsert(
      { user_id: userId, performer_username, followed_at: new Date().toISOString() },
      { onConflict: "user_id, performer_username", ignoreDuplicates: true },
    );

    if (error) {
      req.log.error({ err: error }, "Supabase error following performer");
      res.status(500).json({ error: "Internal server error" });
      return;
    }
    res.status(201).json({ ok: true });
  } catch (err) {
    req.log.error({ err }, "POST /user/follows unexpected error");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.delete("/user/follows/:username", async (req, res) => {
  try {
    const userId = req.user!.id;
    const { error } = await req.supabase!
      .from("performer_follows")
      .delete()
      .eq("user_id", userId)
      .eq("performer_username", req.params.username);

    if (error) {
      req.log.error({ err: error }, "Supabase error unfollowing performer");
      res.status(500).json({ error: "Internal server error" });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    req.log.error({ err }, "DELETE /user/follows/:username unexpected error");
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── Notifications ────────────────────────────────────────────────────────────

router.get("/user/notifications/stats", async (req, res) => {
  try {
    const userId = req.user!.id;
    const [total, unread] = await Promise.all([
      req.supabase!
        .from("user_notifications")
        .select("id", { count: "exact", head: true })
        .eq("user_id", userId),
      req.supabase!
        .from("user_notifications")
        .select("id", { count: "exact", head: true })
        .eq("user_id", userId)
        .eq("is_read", false),
    ]);

    if (total.error || unread.error) {
      req.log.error({ err: total.error || unread.error }, "Supabase error fetching notification stats");
      res.status(500).json({ error: "Internal server error" });
      return;
    }

    res.json({ total: total.count ?? 0, unread: unread.count ?? 0 });
  } catch (err) {
    req.log.error({ err }, "GET /user/notifications/stats unexpected error");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/user/notifications", async (req, res) => {
  try {
    const userId = req.user!.id;
    const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? ""), 10) || 50, 1), 100);
    const offset = Math.max(parseInt(String(req.query.offset ?? ""), 10) || 0, 0);
    const { data, error } = await req.supabase!
      .from("user_notifications")
      .select("id, type, message, related_id, is_read, created_at")
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .range(offset, offset + limit - 1);

    if (error) {
      req.log.error({ err: error }, "Supabase error fetching notifications");
      res.status(500).json({ error: "Internal server error" });
      return;
    }
    res.json(data ?? []);
  } catch (err) {
    req.log.error({ err }, "GET /user/notifications unexpected error");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.put("/user/notifications/read-all", async (req, res) => {
  try {
    const userId = req.user!.id;
    const { error } = await req.supabase!
      .from("user_notifications")
      .update({ is_read: true })
      .eq("user_id", userId)
      .eq("is_read", false);

    if (error) {
      req.log.error({ err: error }, "Supabase error marking notifications read");
      res.status(500).json({ error: "Internal server error" });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    req.log.error({ err }, "PUT /user/notifications/read-all unexpected error");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.put("/user/notifications/read-batch", rateLimit({ bucket: "write", limit: 120, burstLimit: 40 }), async (req, res) => {
  try {
    const userId = req.user!.id;

    const { ids } = req.body as { ids?: unknown };

    // Only accept a bounded list of positive integers; the previous version
    // forwarded arbitrary JSON straight into a PostgREST `in.(...)` filter.
    if (!Array.isArray(ids) || ids.length === 0) {
      res.status(400).json({ error: "ids array required" });
      return;
    }
    if (ids.length > 500) {
      res.status(400).json({ error: "too many ids (max 500)" });
      return;
    }
    const numericIds = [...new Set(ids)];
    if (numericIds.some((id) => !Number.isSafeInteger(Number(id)) || Number(id) <= 0)) {
      res.status(400).json({ error: "ids must be positive integers" });
      return;
    }

    const { error } = await req.supabase!
      .from("user_notifications")
      .update({ is_read: true })
      .eq("user_id", userId)
      .in("id", numericIds.map((id) => Number(id)));

    if (error) {
      req.log.error({ err: error }, "Supabase error marking notifications read (batch)");
      res.status(500).json({ error: "Internal server error" });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    req.log.error({ err }, "PUT /user/notifications/read-batch unexpected error");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.put("/user/notifications/:id/read", async (req, res) => {
  try {
    const userId = req.user!.id;
    const { error } = await req.supabase!
      .from("user_notifications")
      .update({ is_read: true })
      .eq("id", req.params.id)
      .eq("user_id", userId);

    if (error) {
      req.log.error({ err: error }, "Supabase error marking notification read");
      res.status(500).json({ error: "Internal server error" });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    req.log.error({ err }, "PUT /user/notifications/:id/read unexpected error");
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── Sound & Vibration Preferences (global, stored on user_profiles) ────

router.get("/user/sound-preferences", async (req, res) => {
  try {
    const userId = req.user!.id;
    const prefs = await readSoundPrefs(userId, req.user!.user_metadata);
    res.json(prefs);
  } catch (err) {
    req.log.error({ err }, "GET /user/sound-preferences unexpected error");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.put("/user/sound-preferences", async (req, res) => {
  try {
    const userId = req.user!.id;
    const { sound_enabled, vibration_enabled } = req.body as {
      sound_enabled?: boolean;
      vibration_enabled?: boolean;
    };

    const patch: { sound_enabled?: boolean; vibration_enabled?: boolean } = {};
    if (typeof sound_enabled === "boolean") patch.sound_enabled = sound_enabled;
    if (typeof vibration_enabled === "boolean") patch.vibration_enabled = vibration_enabled;
    if (!Object.keys(patch).length) {
      res.json({ ok: true });
      return;
    }

    const saved = await saveSoundPrefs(userId, patch);
    if (!saved) {
      res.status(500).json({ error: "Could not save sound preferences" });
      return;
    }

    res.json({ ok: true });
  } catch (err) {
    req.log.error({ err }, "PUT /user/sound-preferences unexpected error");
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── Notification Preferences ────────────────────────────────────────────

router.get("/user/notification-preferences", async (req, res) => {
  try {
    const userId = req.user!.id;
    const { prefs } = await readNotificationPrefs(
      userId,
      req.user!.user_metadata?.notification_preferences,
    );

    res.json(
      NOTIFICATION_TYPES.map((type) => ({
        type,
        enabled: prefs[type].enabled,
        email_enabled: prefs[type].email_enabled,
      })),
    );
  } catch (err) {
    req.log.error({ err }, "GET /user/notification-preferences unexpected error");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.put("/user/notification-preferences", async (req, res) => {
  try {
    const userId = req.user!.id;
    const { preferences } = req.body as {
      preferences: { type: string; enabled: boolean; email_enabled?: boolean }[];
    };

    if (!Array.isArray(preferences) || preferences.length === 0) {
      res.status(400).json({ error: "preferences array required" });
      return;
    }
    if (preferences.length > NOTIFICATION_TYPES.length) {
      res.status(400).json({ error: "too many preferences" });
      return;
    }

    // Validate types
    for (const p of preferences) {
      if (!p || !(NOTIFICATION_TYPES as readonly string[]).includes(p.type)) {
        res.status(400).json({ error: `Invalid notification type: ${p?.type ?? "unknown"}` });
        return;
      }
    }

    const updates: Record<string, { enabled: boolean; email_enabled: boolean }> = {};
    for (const p of preferences) {
      updates[p.type] = {
        enabled: p.enabled !== false,
        email_enabled: p.email_enabled === true,
      };
    }

    const result = await saveNotificationPrefs(userId, updates);
    if (!result.wroteTable && !result.wroteMetadata) {
      req.log.error({ userId }, "notification preferences could not be persisted anywhere");
      res.status(500).json({ error: "Could not save notification preferences" });
      return;
    }

    res.json({ ok: true });
  } catch (err) {
    req.log.error({ err }, "PUT /user/notification-preferences unexpected error");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.delete("/user/notifications/:id", async (req, res) => {
  try {
    const userId = req.user!.id;
    const { error } = await req.supabase!
      .from("user_notifications")
      .delete()
      .eq("id", req.params.id)
      .eq("user_id", userId);

    if (error) {
      req.log.error({ err: error }, "Supabase error deleting notification");
      res.status(500).json({ error: "Internal server error" });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    req.log.error({ err }, "DELETE /user/notifications/:id unexpected error");
    res.status(500).json({ error: "Internal server error" });
  }
});

// Bulk delete all notifications for the current user
router.delete("/user/notifications", requireAuth, async (req, res) => {
  try {
    const userId = req.user!.id;
    const { error } = await req.supabase!
      .from("user_notifications")
      .delete()
      .eq("user_id", userId);

    if (error) {
      req.log.error({ err: error }, "Supabase error clearing notifications");
      res.status(500).json({ error: "Internal server error" });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    req.log.error({ err }, "DELETE /user/notifications unexpected error");
    res.status(500).json({ error: "Internal server error" });
  }
});

export default router;
