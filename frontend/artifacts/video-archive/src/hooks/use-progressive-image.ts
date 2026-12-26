/**
 * use-progressive-image.ts — return hover media URL immediately without
 * blocking on IndexedDB or swapping `src` to a blob: URL mid-playback.
 *
 * The previous implementation waited for an IDB lookup before mounting the
 * image, fetched the same URL a second time via cacheImage(), and then swapped
 * `src` to a blob: URL — which reset SpriteSlideshow and forced a second full
 * decode of 250-550 KB assets. Returning the URL directly lets the browser
 * HTTP cache and Service Worker (vault-images-v7) stream and cache once.
 */

export interface ProgressiveImageResult {
  src: string | null;
  progress: number | null;
}

export function useProgressiveImage(
  url: string | null | undefined,
  enabled: boolean,
): ProgressiveImageResult {
  return {
    src: enabled && url ? url : null,
    progress: null,
  };
}