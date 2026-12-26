/**
 * Shared recommendation ranking for watch pages — category-isolated.
 *
 * This is the single ranker used by every watch page (Chinese, Japanese,
 * Myanmar, OnlyFans, Fangsung, Studios, Voyeurhouse, Leak, recordings). Each
 * page feeds it a pool already scoped to its own table; this module makes sure
 * recommendations stay INSIDE the current item's category/site and ranks them
 * by real content similarity rather than "newest first".
 *
 * Signals (strongest first):
 *   - shared tags / categories (rarer = stronger)
 *   - shared actors
 *   - title token overlap (covers rows that have no tags at all)
 *   - same source site
 *   - popularity (log views) as a light tie-boost
 *   - recency as the final tie-breaker
 *
 * Isolation: candidates that share the current item's source site AND a
 * category sort ahead of those sharing only one, which sort ahead of unrelated
 * ones — so the list always leads with the same category and only widens to
 * fill `limit`. Mirrored duplicates are collapsed by normalized title.
 */

export interface RecommendationCandidate {
  id: string;
  title: string;
  source_site?: string | null;
  tags?: string[] | null;
  categories?: string[] | null;
  actors?: string[] | null;
  duration_seconds?: number | null;
  scraped_at?: string | null;
  published_at?: string | null;
  views_count?: number | null;
}

export interface RecommendationOptions {
  /** Ids to never recommend (e.g. already-watched). */
  excludeIds?: Iterable<string>;
  /** Max items per primary actor/model before backfilling from overflow (default 2). */
  maxPerActor?: number;
}

function normalizeTitle(title: string | null | undefined): string {
  return (title || "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** Title word set for overlap scoring (drops 1-char noise). */
function tokenize(title: string | null | undefined): Set<string> {
  const out = new Set<string>();
  for (const w of normalizeTitle(title).split(" ")) {
    if (w.length >= 2) out.add(w);
  }
  return out;
}

function tokenOverlap(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const w of a) if (b.has(w)) shared += 1;
  return shared / Math.min(a.size, b.size);
}

function normSet(values: ReadonlyArray<string | null | undefined> | null | undefined): Set<string> {
  const out = new Set<string>();
  for (const v of values || []) {
    const k = (v || "").toLowerCase().trim();
    if (k) out.add(k);
  }
  return out;
}

function countIntersection(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let n = 0;
  for (const v of b) if (a.has(v)) n += 1;
  return n;
}

function buildFrequency(values: ReadonlyArray<string | null | undefined>): Map<string, number> {
  const freq = new Map<string, number>();
  for (const value of values) {
    if (!value) continue;
    const key = value.toLowerCase().trim();
    if (!key) continue;
    freq.set(key, (freq.get(key) || 0) + 1);
  }
  return freq;
}

function timestamp(value: string | null | undefined): number {
  if (!value) return 0;
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? time : 0;
}

/** Pool-size-aware IDF weight: rare attributes score meaningfully higher than
 *  ubiquitous ones even on small 24-60 item candidate pools. */
function overlapWeight(
  freq: Map<string, number>,
  poolSize: number,
  value: string,
  max: number,
): number {
  const count = freq.get(value.toLowerCase().trim()) || 1;
  const idf = Math.log1p(Math.max(1, poolSize) / (count + 1));
  return Math.min(max, Math.max(0.75, idf * 1.4));
}

function durationBoost(
  currentSec: number | null | undefined,
  candidateSec: number | null | undefined,
): number {
  if (!currentSec || !candidateSec || currentSec <= 0 || candidateSec <= 0) return 0;
  const ratio = Math.min(currentSec, candidateSec) / Math.max(currentSec, candidateSec);
  if (ratio >= 0.65) return 1.2;
  if (ratio >= 0.5) return 0.6;
  return 0;
}

function primaryActorKey(actors: ReadonlyArray<string | null | undefined> | null | undefined): string | null {
  if (!actors || actors.length === 0) return null;
  const first = (actors[0] || "").toLowerCase().trim();
  return first || null;
}

export function rankRelatedVideos<T extends RecommendationCandidate>(
  current: T | null | undefined,
  candidates: ReadonlyArray<T>,
  limit: number,
  opts?: RecommendationOptions,
): T[] {
  if (!current || limit <= 0 || candidates.length === 0) return [];

  const exclude = new Set(opts?.excludeIds ?? []);
  const maxPerActor = opts?.maxPerActor ?? 2;
  const currentTitleKey = normalizeTitle(current.title);
  const currentTokens = tokenize(current.title);
  const currentTags = normSet(current.tags);
  const currentCategories = normSet(current.categories);
  const currentActors = normSet(current.actors);
  const currentSite = (current.source_site || "").toLowerCase().trim() || null;
  const hasIsolation = currentCategories.size > 0 || !!currentSite;
  const poolSize = candidates.length;

  const tagFreq = buildFrequency(candidates.flatMap((v) => v.tags || []));
  const categoryFreq = buildFrequency(candidates.flatMap((v) => v.categories || []));

  interface Row {
    video: T;
    score: number;
    isolation: number; // 0 = same category+site, 1 = shares one, 2 = unrelated
    ts: number;
  }

  const rows: Row[] = [];
  for (const video of candidates) {
    if (video.id === current.id || exclude.has(video.id)) continue;
    const titleKey = normalizeTitle(video.title);
    if (currentTitleKey && titleKey === currentTitleKey) continue; // mirror of same clip

    const vSite = (video.source_site || "").toLowerCase().trim() || null;
    const siteMatch = !!currentSite && vSite === currentSite;
    const vCategories = normSet(video.categories);
    const catMatches = countIntersection(currentCategories, vCategories);

    // Isolation tier. With no category/site on the current item we cannot
    // isolate, so everything is tier 0.
    let isolation = 0;
    if (hasIsolation) {
      const catOk = currentCategories.size === 0 || catMatches > 0;
      const siteOk = !currentSite || siteMatch;
      if (catOk && siteOk) isolation = 0;
      else if (catMatches > 0 || siteMatch) isolation = 1;
      else isolation = 2;
    }

    let score = 0;
    for (const tag of normSet(video.tags)) {
      if (currentTags.has(tag)) score += overlapWeight(tagFreq, poolSize, tag, 4);
    }
    for (const category of vCategories) {
      if (currentCategories.has(category)) score += overlapWeight(categoryFreq, poolSize, category, 3);
    }
    if (countIntersection(currentActors, normSet(video.actors)) > 0) score += 2.5;
    score += 2 * tokenOverlap(currentTokens, tokenize(video.title));
    score += durationBoost(current.duration_seconds, video.duration_seconds);
    if (siteMatch) score += 1;
    if (video.views_count && video.views_count > 0) {
      score += Math.min(1.5, Math.log10(video.views_count + 1));
    }

    rows.push({
      video,
      score,
      isolation,
      ts: timestamp(video.scraped_at) || timestamp(video.published_at),
    });
  }

  rows.sort(
    (a, b) => a.isolation - b.isolation || b.score - a.score || b.ts - a.ts,
  );

  // Dedupe by normalized title and apply per-actor diversity cap; overflow
  // backfills so we always fill `limit` when enough distinct clips exist.
  const seen = new Set<string>();
  const actorCounts = new Map<string, number>();
  const result: T[] = [];
  const overflow: T[] = [];
  for (const { video } of rows) {
    const dedupeKey = normalizeTitle(video.title) || video.id;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const actor = primaryActorKey(video.actors);
    if (actor && maxPerActor > 0) {
      const used = actorCounts.get(actor) || 0;
      if (used >= maxPerActor) {
        overflow.push(video);
        continue;
      }
      actorCounts.set(actor, used + 1);
    }

    result.push(video);
    if (result.length >= limit) break;
  }

  if (result.length < limit && overflow.length > 0) {
    for (const video of overflow) {
      result.push(video);
      if (result.length >= limit) break;
    }
  }
  return result;
}
