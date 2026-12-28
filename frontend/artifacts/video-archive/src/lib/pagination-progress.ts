/**
 * Real-time pagination progress manager.
 * Persists user pagination progress per feed/page across in-app navigation,
 * video watch sessions, and browser back/forward transitions.
 */

const STORAGE_PREFIX = "chuglii_page_";
const LAST_FEED_URL_KEY = "chuglii_last_feed_url";

const memoryStore = new Map<string, string>();

function safeGetItem(key: string): string | null {
  try {
    if (typeof window !== "undefined" && window.sessionStorage) {
      return window.sessionStorage.getItem(key);
    }
  } catch {}
  return memoryStore.get(key) ?? null;
}

function safeSetItem(key: string, value: string): void {
  try {
    if (typeof window !== "undefined" && window.sessionStorage) {
      window.sessionStorage.setItem(key, value);
      return;
    }
  } catch {}
  memoryStore.set(key, value);
}

interface SavedFeedState {
  page: number;
  url: string;
  timestamp: number;
}

/**
 * Save current pagination progress for a feed in real-time.
 */
export function savePaginationProgress(
  feedKey: string,
  page: number,
  customUrl?: string,
): void {
  if (!feedKey || page < 1) return;

  const currentUrl =
    customUrl ||
    (typeof window !== "undefined"
      ? `${window.location.pathname}${window.location.search}`
      : "");

  const state: SavedFeedState = {
    page,
    url: currentUrl,
    timestamp: Date.now(),
  };

  safeSetItem(`${STORAGE_PREFIX}${feedKey}`, JSON.stringify(state));

  // Also record as the most recent feed visited
  if (currentUrl) {
    safeSetItem(LAST_FEED_URL_KEY, currentUrl);
  }
}

/**
 * Parse a `?page=` query string value safely into a positive integer >= 1.
 */
export function parsePageParam(
  raw: string | null | undefined,
  fallback = 1,
): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : fallback;
}

/**
 * Retrieve saved pagination progress for a feed. Returns 1 if not saved.
 */
export function getSavedPaginationProgress(feedKey: string): number {
  if (!feedKey) return 1;
  const raw = safeGetItem(`${STORAGE_PREFIX}${feedKey}`);
  if (!raw) return 1;
  try {
    const parsed = JSON.parse(raw) as Partial<SavedFeedState>;
    if (typeof parsed.page === "number" && parsed.page > 0) {
      return parsed.page;
    }
  } catch {}
  return 1;
}

/**
 * Retrieve the saved full URL for a feed (including ?page=... and any filters),
 * falling back to the default path with saved page parameter appended.
 */
export function getSavedFeedUrl(
  feedKey: string,
  defaultPath: string,
): string {
  const raw = safeGetItem(`${STORAGE_PREFIX}${feedKey}`);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Partial<SavedFeedState>;
      if (parsed.url && parsed.url.startsWith("/")) {
        return parsed.url;
      }
      if (typeof parsed.page === "number" && parsed.page > 1) {
        const sep = defaultPath.includes("?") ? "&" : "?";
        return `${defaultPath}${sep}page=${parsed.page}`;
      }
    } catch {}
  }

  // Check last feed URL fallback if feedKey matches the path
  const lastFeed = safeGetItem(LAST_FEED_URL_KEY);
  if (lastFeed && lastFeed.startsWith(defaultPath)) {
    return lastFeed;
  }

  return defaultPath;
}

/**
 * Perform a smart back navigation:
 * Prefers native window.history.back() when history is available,
 * preserving exact scroll position and feed state. Falls back to
 * the saved feed URL or defaultPath.
 */
export function handleSmartBack(
  fallbackPath: string,
  feedKey?: string,
  navigate?: (to: string) => void,
): void {
  if (typeof window === "undefined") return;

  // If the user has history in this session, history.back() restores
  // the exact previous route with query parameters and scroll position.
  if (window.history.length > 1) {
    window.history.back();
    return;
  }

  const destination = feedKey
    ? getSavedFeedUrl(feedKey, fallbackPath)
    : fallbackPath;

  if (navigate) {
    navigate(destination);
  } else {
    window.location.href = destination;
  }
}
