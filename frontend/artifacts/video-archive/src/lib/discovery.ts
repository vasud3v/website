/**
 * Client-side helpers for the cam-recording discovery rails.
 *
 * Ranking itself happens server-side (Cloudflare Worker → Postgres RPCs), so
 * the catalogue never has to be shipped to the browser. These helpers cover the
 * cheap, deterministic work the UI still needs:
 *
 *   - collapse mirrored/cross-posted duplicates by title,
 *   - spread a rail across performers so one prolific streamer cannot fill it,
 *   - keep a rail disjoint from whatever is already on screen.
 *
 * Everything is pure and unit-tested; nothing here knows about users, history
 * or leaks — the sites' leak surfaces use their own ranker.
 */

export interface DiscoveryItem {
  id: string;
  username?: string | null;
  room_title?: string | null;
  filename?: string | null;
}

/**
 * Normalised title used to spot the same clip mirrored on multiple hosts.
 * Filenames double as titles for the archive and are usually unique per
 * recording, so the key deliberately ignores very short strings.
 */
export function recordingTitleKey(item: DiscoveryItem | null | undefined): string {
  const raw = String(item?.room_title || item?.filename || "")
    .toLowerCase()
    .replace(/\.[a-z0-9]{2,5}$/, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  return raw.length >= 6 ? raw : "";
}

/**
 * Trim a ranked pool down to `limit` while keeping the rail varied.
 *
 * The input order is the ranking (best first). We take at most
 * `maxPerPerformer` recordings per performer, then backfill from the overflow
 * so a performer-heavy catalogue still fills the rail.
 */
export function diversifyRecordings<T extends DiscoveryItem>(
  rows: ReadonlyArray<T>,
  limit: number,
  opts: { maxPerPerformer?: number } = {},
): T[] {
  const target = Math.max(0, Math.floor(limit));
  if (target === 0) return [];
  const maxPerPerformer = Math.max(1, Math.floor(opts.maxPerPerformer ?? 2));

  const picked: T[] = [];
  const overflow: T[] = [];
  const seenIds = new Set<string>();
  const seenTitles = new Set<string>();
  const perPerformer = new Map<string, number>();

  for (const item of rows) {
    if (!item || !item.id || seenIds.has(item.id)) continue;

    const titleKey = recordingTitleKey(item);
    if (titleKey && seenTitles.has(titleKey)) continue;

    const performer = String(item.username || "").toLowerCase();
    const count = perPerformer.get(performer) ?? 0;
    if (performer && count >= maxPerPerformer) {
      overflow.push(item);
      continue;
    }

    seenIds.add(item.id);
    if (titleKey) seenTitles.add(titleKey);
    if (performer) perPerformer.set(performer, count + 1);
    picked.push(item);
    if (picked.length >= target) return picked;
  }

  for (const item of overflow) {
    if (picked.length >= target) break;
    if (seenIds.has(item.id)) continue;
    seenIds.add(item.id);
    picked.push(item);
  }

  return picked;
}

/** Drop items whose id or normalised title already appears in `exclude`. */
export function excludeAlreadyShown<T extends DiscoveryItem>(
  rows: ReadonlyArray<T>,
  exclude: ReadonlyArray<DiscoveryItem | string | null | undefined>,
): T[] {
  const ids = new Set<string>();
  const titles = new Set<string>();
  for (const entry of exclude) {
    if (!entry) continue;
    if (typeof entry === "string") {
      ids.add(entry);
      continue;
    }
    if (entry.id) ids.add(entry.id);
    const key = recordingTitleKey(entry);
    if (key) titles.add(key);
  }
  return rows.filter((item) => {
    if (!item || ids.has(item.id)) return false;
    const key = recordingTitleKey(item);
    return !key || !titles.has(key);
  });
}
