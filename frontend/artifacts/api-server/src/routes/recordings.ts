import { Router } from "express";
import {
  ListRecordingsQueryParams,
  GetRecordingParams,
  ListRelatedRecordingsQueryParams,
} from "@workspace/api-zod";
import { supabase } from "../lib/supabase.js";
import { cache } from "../middleware/cache.js";
import { resolveGenderBucket } from "../lib/genders.js";
import { enrichWithSite, enrichSingleWithSite } from "../lib/site-resolver.js";

const router = Router();

/** Escape % and _ in PostgREST ilike patterns to avoid wildcard injection. */
function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, "\\$&");
}

interface SearchToken {
  kind: "tag" | "performer" | "text";
  term: string;
  negated: boolean;
}

function searchArrayLiteral(value: string): string {
  const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `"${escaped}"`;
}

/** Mirror the edge worker's advanced search grammar for non-Pages deployments. */
function tokenizeSearch(raw: string): SearchToken[] {
  const tokens: SearchToken[] = [];
  let i = 0;
  while (i < raw.length && tokens.length < 8) {
    while (i < raw.length && /\s/.test(raw[i])) i++;
    if (i >= raw.length) break;

    let negated = false;
    if (raw[i] === "-" && i + 1 < raw.length && !/\s/.test(raw[i + 1])) {
      negated = true;
      i++;
    }

    let value = "";
    if (raw[i] === '"' || raw[i] === "'") {
      const quote = raw[i++];
      while (i < raw.length && raw[i] !== quote) {
        if (raw[i] === "\\" && i + 1 < raw.length) i++;
        value += raw[i++];
      }
      if (i < raw.length) i++;
    } else {
      while (i < raw.length && !/\s/.test(raw[i])) {
        if ((raw[i] === '"' || raw[i] === "'") && /(^|:)$/.test(value)) {
          const quote = raw[i++];
          while (i < raw.length && raw[i] !== quote) {
            if (raw[i] === "\\" && i + 1 < raw.length) i++;
            value += raw[i++];
          }
          if (i < raw.length) i++;
        } else {
          value += raw[i++];
        }
      }
    }

    const lower = value.toLowerCase();
    let kind: SearchToken["kind"] = "text";
    let term = value;
    if (lower.startsWith("tag:")) {
      kind = "tag";
      term = value.slice(4);
    } else if (lower.startsWith("performer:") || lower.startsWith("user:")) {
      kind = "performer";
      term = value.slice(value.indexOf(":") + 1);
    } else if (value.startsWith("#")) {
      kind = "tag";
      term = value.slice(1);
    }

    term = term.trim();
    if (term) tokens.push({ kind, term, negated });
  }
  return tokens;
}

function applySearchTokens(query: any, tokens: SearchToken[]): any {
  let next = query;
  for (const token of tokens) {
    const like = `*${escapeLike(token.term)}*`;
    const clause = token.kind === "tag"
      ? `(tags.cs.{${searchArrayLiteral(token.term.toLowerCase())}})`
      : token.kind === "performer"
        ? `(username.ilike.${like})`
        : `(username.ilike.${like},room_title.ilike.${like},filename.ilike.${like},tags.cs.{${searchArrayLiteral(token.term.toLowerCase())}})`;
    next = token.negated ? next.not("or", clause) : next.or(clause);
  }
  return next;
}

const LIST_COLS = "id,channel_id,username,filename,timestamp,room_title,tags,viewers,resolution,framerate,filesize,duration,gender,thumbnail_url,sprite_url,embed_url,preview_url,instance_id,created_at,updated_at";
const RELATED_COLS = "id,username,timestamp,room_title,tags,viewers,resolution,framerate,filesize,duration,gender,thumbnail_url,sprite_url,preview_url";
const POOL_COLS = "id,username,tags,gender,timestamp,viewers,thumbnail_url,sprite_url,preview_url";

// ─── Mirror enrichment ─────────────────────────────────────────────────────
// Mirrors are written to `preview_images` by the upload pipeline, but the
// `recordings_with_links` view has no mirror columns and the base `recordings`
// table is only sparsely populated. Measured 2026-09-26 over the full tables:
//
//   recordings        30,385 rows   thumbnail_mirrors     171 (0.6%)
//                                   sprite_mirrors       125 (0.4%)
//                                   preview_mirrors      923 (3.0%)
//   preview_images   30,414 rows   thumbnail_mirrors 19,401 (63.8%)
//                                   sprite_mirrors   19,202 (63.1%)
//                                   preview_mirrors  20,089 (66.1%)
//
// So reading mirrors only from `recordings` stranded ~15,355 recordings' worth
// of fallback URLs and left the frontend with nothing to fall back to. Read
// BOTH tables and merge per host.
//
// `preview_images` is exactly 1:1 with `recordings` (30,140 distinct
// recording_id over 30,140 non-null rows, zero multi-row), so no de-dup is
// needed, but the merge is written defensively anyway. 274 preview_images rows
// have a null recording_id and are skipped by the `in` filter.
const MIRROR_COLS = "id,thumbnail_mirrors,sprite_mirrors,preview_mirrors";
const PREVIEW_MIRROR_COLS = "recording_id,thumbnail_mirrors,sprite_mirrors,preview_mirrors";
const MIRROR_KEYS = ["thumbnail_mirrors", "sprite_mirrors", "preview_mirrors"] as const;

/**
 * A mirror payload is only useful if it has at least one non-empty host URL.
 * The pipeline writes a fair number of literal `{}` objects (14,264 of them),
 * which are truthy — so a naive `if (mirrors)` check treats them as real mirror
 * data and the frontend ends up with an empty fallback chain that looks
 * populated. Treat them as absent.
 */
function nonEmptyMirrorMap(value: unknown): Record<string, string> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entries = Object.entries(value as Record<string, unknown>).filter(
    (entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length > 0,
  );
  return entries.length ? Object.fromEntries(entries) : null;
}

/**
 * Merge two mirror payloads for the same recording, host by host. `preferred`
 * (the `recordings` table) wins per-host; the `fallback` (preview_images) only
 * contributes hosts the preferred payload is missing, so merging can only ever
 * widen the fallback chain, never reorder or replace a canonical URL.
 */
function mergeMirrorMaps(
  preferred: unknown,
  fallback: unknown,
): Record<string, string> | null {
  const a = nonEmptyMirrorMap(preferred);
  const b = nonEmptyMirrorMap(fallback);
  if (!a) return b;
  if (!b) return a;
  return { ...b, ...a };
}

/**
 * Fetch mirror payloads for the given recording ids from BOTH `recordings`
 * (sparse but canonical) and `preview_images` (the populated one), merged per
 * host. Returns a map keyed by recording id.
 */
async function fetchMirrors(
  ids: string[],
): Promise<Map<string, Record<string, Record<string, string> | null>>> {
  const mirrorMap = new Map<string, Record<string, Record<string, string> | null>>();
  if (ids.length === 0) return mirrorMap;

  // Best row wins per column, so a later source only fills gaps.
  const apply = (id: string, key: string, value: unknown) => {
    if (!id) return;
    let entry = mirrorMap.get(id);
    if (!entry) mirrorMap.set(id, (entry = {}));
    entry[key] = mergeMirrorMaps(entry[key], value);
  };

  // Batch in chunks of 100 to stay well under PostgREST limits on both the
  // `in` list and the response row cap.
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    if (chunk.length === 0) continue;

    const [rec, prev] = await Promise.all([
      supabase.from("recordings").select(MIRROR_COLS).in("id", chunk),
      supabase
        .from("preview_images")
        .select(PREVIEW_MIRROR_COLS)
        .in("recording_id", chunk),
    ]);

    for (const row of rec.data ?? [])
      for (const key of MIRROR_KEYS) apply(row.id, key, row[key]);

    for (const row of prev.data ?? [])
      for (const key of MIRROR_KEYS) apply(row.recording_id, key, row[key]);
  }
  return mirrorMap;
}

/** Enrich an array of recordings with mirror data from both mirror sources and origin site */
async function enrichWithMirrors(rows: any[]): Promise<any[]> {
  const ids = rows.map(r => r.id).filter(Boolean);
  const mirrorMap = await fetchMirrors(ids);
  const withMirrors = rows.map(r => {
    const mirrors = mirrorMap.get(r.id);
    if (!mirrors) return r;
    // Don't overwrite an existing mirror field with null/empty: a row that
    // already carries mirrors inline keeps them.
    const merged = { ...r };
    for (const key of MIRROR_KEYS) {
      const value = mirrors[key];
      if (value && Object.keys(value).length) merged[key] = value;
    }
    return merged;
  });
  return enrichWithSite(withMirrors);
}

/** Enrich a single recording object with mirror data from both sources and origin site */
async function enrichSingleWithMirrors(row: any): Promise<any> {
  if (!row?.id) return enrichSingleWithSite(row);
  const mirrorMap = await fetchMirrors([row.id]);
  const mirrors = mirrorMap.get(row.id);
  const merged = { ...row };
  if (mirrors) {
    for (const key of MIRROR_KEYS) {
      const value = mirrors[key];
      if (value && Object.keys(value).length) merged[key] = value;
    }
  }
  return enrichSingleWithSite(merged);
}

// ─── LIST RECORDINGS ────────────────────────────────────────────────────────

router.get("/recordings", cache({ ttlSeconds: 90, staleSeconds: 300, tags: ["recordings", "search"] }), async (req, res) => {
  try {
    const parsed = ListRecordingsQueryParams.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid query params" });
      return;
    }

    const { page = 1, limit = 24, search, tags, gender, username, resolution, sort } = parsed.data;
    const normalizedPage = Math.max(1, page);
    const normalizedLimit = Math.min(Math.max(1, limit), 100);
    const searchTokens = tokenizeSearch(search?.trim() || "");

    // Estimate counts for text searches. Exact counts force Postgres to walk
    // every matching row on broad substring terms, even though the UI only
    // needs a useful page count. Unfiltered browsing keeps exact counts.
    const countMode: "exact" | "estimated" = searchTokens.length > 0 ? "estimated" : "exact";
    const ascending = sort === "oldest";
    const sortCol = sort === "largest" ? "filesize" : sort === "popular" ? "viewers" : "timestamp";

    // Reuse the same filters for the schema-cache retry path as well; the old
    // retry rebuilt only sort/page and could accidentally return unfiltered data.
    const buildQuery = () => {
      let next = supabase
        .from("linked_recordings")
        .select(LIST_COLS, { count: countMode })
        .not("thumbnail_url", "is", null);

      if (searchTokens.length > 0) {
        next = applySearchTokens(next, searchTokens);
      }
      if (tags) {
        const tagList = tags.split(",").map((t: string) => t.trim()).filter(Boolean);
        if (tagList.length > 0) next = next.overlaps("tags", tagList);
      }
      if (gender) {
        const genderMatch = resolveGenderBucket(gender);
        if (genderMatch) next = next.in("gender", genderMatch);
      }
      if (username) next = next.eq("username", username);
      if (resolution) next = next.eq("resolution", resolution);

      return next.order(sortCol, { ascending, nullsFirst: false }).order("id", { ascending: false });
    };

    let query = buildQuery();

    const offset = (normalizedPage - 1) * normalizedLimit;
    let data: unknown[] | null = null;
    let error: unknown = null;
    let count: number | null = null;

    try {
      const result = await query.range(offset, offset + normalizedLimit - 1);
      data = result.data;
      error = result.error;
      count = result.count;
    } catch (e) {
      error = e;
    }

    // PGRST205: table not in PostgREST schema cache — refresh and retry once
    if (error && typeof error === "object" && (error as any).code === "PGRST205") {
      req.log.warn("Schema cache miss (PGRST205), refreshing and retrying");
      await import("../lib/supabase.js").then((m) => (m as any).refreshSupabaseSchema());
      const retryQuery = buildQuery().range(offset, offset + normalizedLimit - 1);
      const retryResult = await retryQuery;
      data = retryResult.data;
      error = retryResult.error;
      count = retryResult.count;
    }

    if (error) {
      req.log.error({ err: error }, "Supabase error listing recordings");
      res.status(500).json({ error: "Failed to fetch recordings" });
      return;
    }

    const enriched = await enrichWithMirrors(data ?? []);

    res.json({
      data: enriched,
      total: count ?? 0,
      totalIsEstimate: searchTokens.length > 0,
      page: normalizedPage,
      limit: normalizedLimit,
      totalPages: Math.ceil((count ?? 0) / normalizedLimit),
    });
  } catch (err) {
    req.log.error({ err }, "GET /recordings unexpected error");
    res.status(500).json({ error: "Failed to fetch recordings" });
  }
});

// ─── RECOMMENDATIONS ────────────────────────────────────────────────────────

router.get("/recordings/recommendations", async (req, res) => {
  try {
    // Never cache: the output is personalized by the caller's watch history,
    // follows, saves and watch-later list. Sharing one cache entry across
    // users (or the CDN) would leak one user's preferences to everyone.
    res.set("Cache-Control", "private, no-store");
    const page = Math.max(1, parseInt(String(req.query.page ?? "1"), 10) || 1);
    const limit = Math.min(Math.max(1, parseInt(String(req.query.limit ?? "12"), 10) || 12), 100);
    const excludeRaw = typeof req.query.exclude === "string" ? req.query.exclude : "";
    const exclude = excludeRaw.split(",").map(s => s.trim()).filter(Boolean).slice(0, 200);
    const MAX_POOL = 1000;
    const seenIds = new Set<string>(exclude);

    let userTagFreq: Record<string, number> = {};
    let userPerformerFreq: Record<string, number> = {};
    let followedPerformers = new Set<string>();
    let savedTags: Record<string, number> = {};
    let savedPerformers: Record<string, number> = {};
    let watchLaterIds = new Set<string>();
    let watchedGenders: Record<string, number> = {};
    let isAuthenticated = false;

    const authHeader = req.headers.authorization;
    if (authHeader?.startsWith("Bearer ")) {
      try {
        const { data: { user }, error: authError } = await supabase.auth.getUser(authHeader.slice(7));
        if (!authError && user) {
          isAuthenticated = true;
          const uid = user.id;

          const { data: history } = await supabase
            .from("watch_history")
            .select("recording_id, metadata, progress_seconds, duration_seconds, watched_at")
            .eq("user_id", uid)
            .order("watched_at", { ascending: false })
            .limit(100);

          const historyRecordingIds: string[] = [];
          const completionWeights = new Map<string, number>();
          if (history && history.length > 0) {
            for (const h of history) {
              if (h.recording_id) {
                seenIds.add(h.recording_id);
                historyRecordingIds.push(h.recording_id);
                const progress = Number(h.progress_seconds) || 0;
                const duration = Number(h.duration_seconds) || 1;
                const ratio = duration > 0 ? Math.min(progress / duration, 1) : 0.5;
                const cw = ratio < 0.1 ? 0.1 : ratio < 0.5 ? 0.5 : ratio < 0.8 ? 1 : 2;
                const daysAgo = h.watched_at ? (Date.now() - new Date(h.watched_at).getTime()) / 86400000 : 30;
                completionWeights.set(h.recording_id, cw * Math.max(0.5, 1 - daysAgo / 30));
              }
            }
          }

          const { data: follows } = await supabase.from("performer_follows").select("performer_username").eq("user_id", uid);
          if (follows) for (const f of follows) { if (f.performer_username) followedPerformers.add(f.performer_username); }

          const { data: saved } = await supabase.from("saved_videos").select("recording_id").eq("user_id", uid);
          const savedRecordingIds: string[] = [];
          if (saved) for (const s of saved) { if (s.recording_id) { savedRecordingIds.push(s.recording_id); seenIds.add(s.recording_id); } }

          const { data: watchLater } = await supabase.from("watch_later_items").select("recording_id").eq("user_id", uid);
          const watchLaterRecordingIds: string[] = [];
          if (watchLater) for (const w of watchLater) { if (w.recording_id) { watchLaterRecordingIds.push(w.recording_id); watchLaterIds.add(w.recording_id); seenIds.add(w.recording_id); } }

          const allIds = [...new Set([...historyRecordingIds, ...savedRecordingIds, ...watchLaterRecordingIds])];
          if (allIds.length > 0) {
            const { data: metaRows } = await supabase.from("recordings_with_links").select("id, username, tags, gender").in("id", allIds);
            if (metaRows) {
              const idToMeta = new Map(metaRows.map((r: any) => [r.id, r]));
              for (const hid of historyRecordingIds) {
                const m = idToMeta.get(hid);
                if (!m) continue;
                const cw = completionWeights.get(hid) ?? 0.5;
                if (m.tags) for (const tag of m.tags) userTagFreq[tag] = (userTagFreq[tag] ?? 0) + cw;
                if (m.username) userPerformerFreq[m.username] = (userPerformerFreq[m.username] ?? 0) + cw;
                if (m.gender) watchedGenders[m.gender] = (watchedGenders[m.gender] ?? 0) + cw;
              }
              for (const sid of savedRecordingIds) {
                const m = idToMeta.get(sid);
                if (!m) continue;
                if (m.tags) for (const tag of m.tags) savedTags[tag] = (savedTags[tag] ?? 0) + 2;
                if (m.username) savedPerformers[m.username] = (savedPerformers[m.username] ?? 0) + 2;
              }
            }
          }
        }
      } catch (err) {
        req.log?.debug?.({ err }, "Optional auth user lookup for recommendations failed");
      }
    }

    const logWeight = (n: number) => Math.log10(n + 1);
    const diversify = (items: any[], pageSize: number, maxPerPerformer = 2): any[] => {
      const result: any[] = [];
      const pc: Record<string, number> = {};
      const w = [...items];
      while (result.length < pageSize && w.length > 0) {
        let p = -1;
        for (let i = 0; i < w.length; i++) { if ((pc[w[i].username || "unknown"] ?? 0) < maxPerPerformer) { p = i; break; } }
        if (p === -1) p = 0;
        const item = w.splice(p, 1)[0];
        const k = item.username || "unknown";
        pc[k] = (pc[k] ?? 0) + 1;
        result.push(item);
      }
      return result;
    };

    const scored: any[] = [];
    const addScored = (rows: any[] | null, baseScore: number) => {
      for (const r of (rows ?? [])) {
        if (seenIds.has(r.id)) continue;
        let score = baseScore;
        if (isAuthenticated) {
          for (const tag of r.tags ?? []) {
            if (userTagFreq[tag]) score += logWeight(userTagFreq[tag]) * 15;
            if (savedTags[tag]) score += logWeight(savedTags[tag]) * 30;
          }
          if (r.username) {
            if (userPerformerFreq[r.username]) score += logWeight(userPerformerFreq[r.username]) * 25;
            if (savedPerformers[r.username]) score += logWeight(savedPerformers[r.username]) * 40;
            if (followedPerformers.has(r.username)) score += 50;
          }
          const pg = Object.entries(watchedGenders).sort((a, b) => b[1] - a[1])[0]?.[0];
          if (pg && r.gender === pg) score += 5;
          if (watchLaterIds.has(r.id)) score += 20;
        }
        score += logWeight(r.viewers ?? 0) * 3;
        const ageDays = r.timestamp ? (Date.now() - new Date(r.timestamp).getTime()) / 86400000 : 999;
        score += Math.max(0, 30 - ageDays * 0.5) + (Math.random() - 0.5) * 8;
        scored.push({ ...r, _score: score });
        seenIds.add(r.id);
      }
    };

    if (isAuthenticated) {
      const POOL = Math.min(Math.max(page * limit * 4, limit * 10), MAX_POOL);
      const { data } = await supabase.from("linked_recordings").select(POOL_COLS).not("thumbnail_url", "is", null).order("timestamp", { ascending: false }).order("id", { ascending: false }).limit(POOL * 2);
      addScored(data, 0);
      scored.sort((a: any, b: any) => b._score - a._score);
    } else {
      const POOL = Math.min(Math.max(page * limit * 4, limit * 10), MAX_POOL);
      const [newest, popular] = await Promise.all([
        supabase.from("linked_recordings").select(POOL_COLS).not("thumbnail_url", "is", null).order("timestamp", { ascending: false }).order("id", { ascending: false }).limit(POOL),
        supabase.from("linked_recordings").select(POOL_COLS).not("thumbnail_url", "is", null).order("viewers", { ascending: false, nullsFirst: false }).order("id", { ascending: false }).limit(POOL),
      ]);
      addScored(newest.data, 80);
      addScored(popular.data, 20);
      scored.sort((a: any, b: any) => b._score - a._score);
    }

    const diversified = diversify(scored, scored.length, 2);
    const totalItems = diversified.length;
    const totalPages = Math.ceil(totalItems / limit) || 1;
    const safePage = Math.min(page, totalPages);
    const offset = (safePage - 1) * limit;
    const pageRows = diversified.slice(offset, offset + limit).map(({ _score, ...r }: any) => r);
    const enriched = await enrichWithMirrors(pageRows);

    res.json({ data: enriched, total: totalItems, page: safePage, limit, totalPages });
  } catch (err) {
    req.log.error({ err }, "GET /recordings/recommendations unexpected error");
    res.status(500).json({ error: "Failed to get recommendations" });
  }
});

// ─── RELATED ────────────────────────────────────────────────────────────────

router.get("/recordings/related", async (req, res) => {
  try {
    // Personalized ordering (based on the caller's history) — never cache
    // across users or at the CDN.
    res.set("Cache-Control", "private, no-store");
    const parsed = ListRelatedRecordingsQueryParams.safeParse(req.query);
    if (!parsed.success) { res.status(400).json({ error: "Invalid query params" }); return; }
    const { id, limit = 8 } = parsed.data;

    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) { res.json([]); return; }

    const { data: recording, error: recError } = await supabase
      .from("linked_recordings").select("username, tags, gender").eq("id", id).single();
    if (recError || !recording) { res.json([]); return; }

    let userTagFreq: Record<string, number> = {};
    let userPerformerFreq: Record<string, number> = {};
    let isAuthenticated = false;
    const seenIds = new Set<string>([id]);

    const authHeader = req.headers.authorization;
    if (authHeader?.startsWith("Bearer ")) {
      try {
        const { data: { user }, error: authError } = await supabase.auth.getUser(authHeader.slice(7));
        if (!authError && user) {
          isAuthenticated = true;
          const { data: history } = await supabase.from("watch_history").select("recording_id").eq("user_id", user.id).order("watched_at", { ascending: false }).limit(50);
          if (history && history.length > 0) {
            for (const h of history) if (h.recording_id) seenIds.add(h.recording_id);
            const historyIds = history.map((h) => h.recording_id).filter(Boolean);
            if (historyIds.length > 0) {
              const { data: hr } = await supabase.from("recordings_with_links").select("username, tags").in("id", historyIds);
              if (hr) for (const r of hr) {
                if (r.tags) for (const tag of r.tags) userTagFreq[tag] = (userTagFreq[tag] ?? 0) + 1;
                if (r.username) userPerformerFreq[r.username] = (userPerformerFreq[r.username] ?? 0) + 1;
              }
            }
          }
        }
      } catch (err) {
        req.log?.debug?.({ err }, "Optional auth user lookup for related recordings failed");
      }
    }

    // 1. Same performer
    const { data: performerData } = await supabase
      .from("linked_recordings").select(RELATED_COLS)
      .neq("id", id).eq("username", recording.username).not("thumbnail_url", "is", null).order("timestamp", { ascending: false }).order("id", { ascending: false }).limit(limit);

    // 2. Tag-based
    let tagResults: any[] = [];
    if (recording.tags && recording.tags.length > 0) {
      const sourceTags = new Set(recording.tags);
      const { data } = await supabase
        .from("linked_recordings").select(RELATED_COLS)
        .neq("id", id).neq("username", recording.username).not("thumbnail_url", "is", null).overlaps("tags", recording.tags)
        .order("timestamp", { ascending: false }).order("id", { ascending: false }).limit(limit * 3);

      tagResults = (data ?? []).map((r: any) => {
        let score = (r.tags ?? []).filter((t: string) => sourceTags.has(t)).length * 15;
        if (isAuthenticated) {
          for (const tag of r.tags ?? []) score += (userTagFreq[tag] ?? 0) * 3;
          if (r.username && userPerformerFreq[r.username]) score += userPerformerFreq[r.username] * 10;
          if (recording.gender && r.gender === recording.gender) score += 3;
        }
        score += (r.viewers ?? 0) * 0.01;
        return { ...r, _score: score };
      });
      tagResults.sort((a: any, b: any) => b._score - a._score);
    }

    // 3. Merge
    const merged: any[] = [];
    const seen = new Set(seenIds);
    for (const r of (performerData ?? [])) { if (!seen.has(r.id)) { seen.add(r.id); merged.push(r); } if (merged.length >= limit) { res.json(merged); return; } }
    for (const r of tagResults) { if (merged.length >= limit) break; if (!seen.has(r.id)) { seen.add(r.id); const { _score, ...c } = r; merged.push(c); } }

    // 4. Gender fallback
    if (merged.length < limit && recording.gender) {
      const { data } = await supabase.from("linked_recordings").select(RELATED_COLS).neq("id", id).neq("username", recording.username).not("thumbnail_url", "is", null).eq("gender", recording.gender).order("viewers", { ascending: false, nullsFirst: false }).order("id", { ascending: false }).limit(limit * 2);
      for (const r of (data ?? [])) { if (merged.length >= limit) break; if (!seen.has(r.id)) { seen.add(r.id); merged.push(r); } }
    }

    // 5. Popular fallback
    if (merged.length < limit) {
      const { data } = await supabase.from("linked_recordings").select(RELATED_COLS).neq("id", id).neq("username", recording.username).not("thumbnail_url", "is", null).order("viewers", { ascending: false, nullsFirst: false }).order("id", { ascending: false }).limit(limit * 3);
      for (const r of (data ?? [])) { if (merged.length >= limit) break; if (!seen.has(r.id)) { seen.add(r.id); merged.push(r); } }
    }

    const enriched = await enrichWithMirrors(merged.slice(0, limit));
    res.json(enriched);
  } catch (err) {
    req.log.error({ err, id: req.query.id }, "GET /recordings/related unexpected error");
    res.status(500).json({ error: "Failed to get related recordings" });
  }
});

// ─── SINGLE RECORDING ──────────────────────────────────────────────────────

router.get("/recordings/:id", cache({ ttlSeconds: 120, staleSeconds: 600, tags: ["recordings"] }), async (req, res) => {
  try {
    const parsed = GetRecordingParams.safeParse(req.params);
    if (!parsed.success) { res.status(400).json({ error: "Invalid params" }); return; }
    const { id } = parsed.data;

    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) { res.status(404).json({ error: "Recording not found" }); return; }

    const { data, error } = await supabase
      .from("linked_recordings").select("*").eq("id", id).single();

    if (error) {
      if (error.code === "PGRST116") { res.status(404).json({ error: "Recording not found" }); return; }
      req.log.error({ err: error, id }, "Supabase error fetching recording");
      res.status(500).json({ error: "Failed to fetch recording" });
      return;
    }
    if (!data) { res.status(404).json({ error: "Recording not found" }); return; }

    const enriched = await enrichSingleWithMirrors(data);
    res.json(enriched);
  } catch (err) {
    req.log.error({ err, id: req.params.id }, "GET /recordings/:id unexpected error");
    res.status(500).json({ error: "Failed to fetch recording" });
  }
});

export default router;
