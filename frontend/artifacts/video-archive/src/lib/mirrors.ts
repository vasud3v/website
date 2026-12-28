/**
 * Mirror fallback utility.
 * Builds an ordered list of URLs to try: primary first, then mirrors in priority order.
 * Host priority: Catbox > Pixhost > ImgChest > ImgPile > iili.io/freeimage.host (most reliable first)
 */

export const MIRROR_HOST_PRIORITY = [
  "Catbox",
  "Pixhost",
  "ImgChest",
  "MewPocket",
  "ImgPile",
  "freeimage.host",
];

export interface MirrorMap {
  [host: string]: string;
}

export interface UrlFallbackConfig {
  primaryUrl: string | null | undefined;
  mirrors: MirrorMap | null | undefined;
  preferAnimated?: boolean; // prefer .webp/.mp4_preview over .th.webp
}

/**
 * Build an ordered array of URLs to try, from most preferred to least.
 * Returns empty array if no URLs available.
 */
export function buildUrlFallbacks(config: UrlFallbackConfig): string[] {
  const { primaryUrl, mirrors, preferAnimated } = config;

  // Gather all URLs (primary first, then mirrors in host priority order), deduped.
  const ordered: string[] = [];
  const push = (url: string | null | undefined) => {
    if (url && isValidUrl(url) && !ordered.includes(url)) ordered.push(url);
  };

  push(primaryUrl);
  if (mirrors && typeof mirrors === "object") {
    for (const host of MIRROR_HOST_PRIORITY) push(mirrors[host]);
    for (const [host, url] of Object.entries(mirrors)) {
      if (!MIRROR_HOST_PRIORITY.includes(host)) push(url);
    }
  }

  // Thumbnails/sprites: keep primary first, then mirrors — no reordering.
  if (!preferAnimated) return ordered;

  // Previews: prefer animated sources (.webp / .mp4_preview) over static
  // thumbnails (.th.webp). Try every animated URL first, then static ones as a
  // last resort — so an animated catbox/pixhost mirror is used even when the
  // primary preview_url happens to be a static iili.io thumbnail.
  const animated = ordered.filter((u) => !isStaticThumbnail(u));
  const staticUrls = ordered.filter((u) => isStaticThumbnail(u));
  return [...animated, ...staticUrls];
}

/**
 * Check if URL is a static thumbnail (not animated)
 */
function isStaticThumbnail(url: string): boolean {
  return /\.th\.webp$/i.test(url) || /_thumb\./i.test(url);
}

function isValidUrl(url: string): boolean {
  try {
    new URL(url);
    return true;
  } catch {
    return false;
  }
}

/**
 * Get the best single URL for a given media type (thumbnail/sprite/preview)
 * considering mirrors and preferences.
 */
export function getBestUrl(
  primaryUrl: string | null | undefined,
  mirrors: MirrorMap | null | undefined,
  options: { preferAnimated?: boolean; type?: "preview" | "thumbnail" | "sprite" } = {}
): string | null {
  const urls = buildUrlFallbacks({ primaryUrl, mirrors, preferAnimated: options.preferAnimated ?? (options.type === "preview") });
  return urls[0] || primaryUrl || null;
}

/**
 * Build all fallback URLs for VideoCard preview (handles both image and video previews)
 */
/**
 * Catbox assets are substantially slower when loaded directly from browsers and
 * cannot be reliably fetched by the server proxy. If a recording has a usable
 * alternate, try every non-Catbox host before Catbox rather than letting the
 * primary Catbox URL monopolize the request while a faster mirror sits idle.
 * Preserve the relative priority within both groups.
 */
function preferNonCatboxFirst(urls: string[]): string[] {
  const fastOrProxyable: string[] = [];
  const catbox: string[] = [];
  for (const url of urls) {
    try {
      const host = new URL(url).hostname.toLowerCase();
      if (host === "catbox.moe" || host.endsWith(".catbox.moe")) {
        catbox.push(url);
      } else {
        fastOrProxyable.push(url);
      }
    } catch {
      fastOrProxyable.push(url);
    }
  }
  return fastOrProxyable.length > 0 ? [...fastOrProxyable, ...catbox] : urls;
}

export function buildPreviewFallbacks(recording: {
  preview_url?: string | null;
  preview_mirrors?: Record<string, string> | null;
}): string[] {
  const urls = buildUrlFallbacks({
    primaryUrl: recording.preview_url,
    mirrors: recording.preview_mirrors,
    preferAnimated: true,
  });
  // Keep animated previews ahead of static thumbnails, but prefer an alternate
  // animated host over a throttled Catbox animated file when one exists.
  const animated = urls.filter((url) => !isStaticThumbnail(url));
  const staticUrls = urls.filter((url) => isStaticThumbnail(url));
  return [...preferNonCatboxFirst(animated), ...preferNonCatboxFirst(staticUrls)];
}

/**
 * Build all fallback URLs for sprite.
 */
export function buildSpriteFallbacks(recording: {
  sprite_url?: string | null;
  sprite_mirrors?: Record<string, string> | null;
}): string[] {
  const urls = preferNonCatboxFirst(buildUrlFallbacks({
    primaryUrl: recording.sprite_url,
    mirrors: recording.sprite_mirrors,
    preferAnimated: false,
  }));
  // The sprite-shrink job re-hosts each sheet at ~1600px (identical 4x4 grid
  // and framing, ~2.5x fewer bytes) and stores it here. Fleet metadata writers
  // can revert sprite_url to the DVR's 2560px original, so when the small
  // variant exists it always loads first — it is strictly better and
  // frame-identical.
  const small = recording.sprite_mirrors?.SpriteSmall;
  if (small && isValidUrl(small)) {
    const i = urls.indexOf(small);
    if (i > 0) urls.splice(i, 1);
    if (i !== 0) urls.unshift(small);
  }
  return urls;
}

/**
 * Build all fallback URLs for thumbnail.
 */
export function buildThumbnailFallbacks(recording: {
  thumbnail_url?: string | null;
  thumbnail_mirrors?: Record<string, string> | null;
}): string[] {
  return preferNonCatboxFirst(buildUrlFallbacks({
    primaryUrl: recording.thumbnail_url,
    mirrors: recording.thumbnail_mirrors,
    preferAnimated: false,
  }));
}