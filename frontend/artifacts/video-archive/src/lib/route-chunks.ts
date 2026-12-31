import { isConnectionConstrained } from "@/lib/connection";

/**
 * Central registry of lazily-loaded route chunks. Used by the layout/nav
 * prefetchers AND the route list so there's a single source of truth for the
 * dynamic `import()` fns — hovering/focusing a link and the predictive
 * prefetcher can warm the exact chunk React.lazy would otherwise fetch on
 * navigation.
 *
 * Longest-prefix matching means `/performers/:username` (PerformerProfile)
 * shares the same chunk as `/performers` — prefetching the list warms the
 * profile page too.
 */

const ROUTE_IMPORTS: ReadonlyArray<[string, () => Promise<unknown>]> = [
  ["/video", () => import("@/pages/VideoDetail")],
  ["/browse", () => import("@/pages/Browse")],
  ["/performers", () => import("@/pages/PerformersList")],
  ["/tags", () => import("@/pages/TagsPage")],
  ["/playlists", () => import("@/pages/Playlists")],
  ["/collections", () => import("@/pages/Collections")],
  ["/my-clips", () => import("@/pages/MyClips")],
  ["/clips", () => import("@/pages/ClipsPage")],
  ["/bookmarks", () => import("@/pages/Bookmarks")],
  ["/watch-later", () => import("@/pages/WatchLater")],
  ["/history", () => import("@/pages/History")],
  ["/analytics", () => import("@/pages/Analytics")],
  ["/request", () => import("@/pages/RequestPage")],
  ["/my-requests", () => import("@/pages/MyRequests")],
  ["/following", () => import("@/pages/Following")],
  ["/notifications", () => import("@/pages/Notifications")],
  ["/settings", () => import("@/pages/Settings")],
  ["/profile", () => import("@/pages/Profile")],
  ["/user", () => import("@/pages/Profile")],
  ["/premium", () => import("@/pages/Premium")],
  ["/live/", () => import("@/pages/LiveWatch")],
  ["/live", () => import("@/pages/LiveFeed")],
  ["/leak/spicymms/video", () => import("@/pages/LeakWatch")],
  ["/leak/desi49/video", () => import("@/pages/LeakWatch")],
  ["/leak/mydesi/video", () => import("@/pages/LeakWatch")],
  ["/leak/indianbfclips/video", () => import("@/pages/LeakWatch")],
  ["/leak/video", () => import("@/pages/LeakWatch")],
  ["/leak", () => import("@/pages/LeakFeed")],
  ["/japanese/video", () => import("@/pages/JapaneseWatch")],
  ["/japanese", () => import("@/pages/JapaneseFeed")],
  ["/myanmar/samusar/video", () => import("@/pages/MyanmarWatch")],
  ["/myanmar/video", () => import("@/pages/MyanmarWatch")],
  ["/myanmar", () => import("@/pages/MyanmarFeed")],
  ["/voyeurhouse", () => import("@/pages/VoyeurhouseFeed")],
  ["/chinese/madouer/video", () => import("@/pages/StudiosWatch")],
  ["/chinese/madouer", () => import("@/pages/StudiosFeed")],
  ["/chinese/dasj91/video", () => import("@/pages/StudiosWatch")],
  ["/chinese/madouhd/video", () => import("@/pages/StudiosWatch")],
  ["/chinese/dasj91", () => import("@/pages/StudiosFeed")],
  ["/chinese/madouhd", () => import("@/pages/StudiosFeed")],
  ["/chinese/fangsung/video", () => import("@/pages/FangsungWatch")],
  ["/chinese/fangsung", () => import("@/pages/ChineseFeed")],
  ["/chinese/tanhua911/video", () => import("@/pages/Tanhua911Watch")],
  ["/chinese/tanhua911", () => import("@/pages/ChineseFeed")],
  ["/chinese/911tanhua", () => import("@/pages/ChineseFeed")],
  ["/chinese/95da/video", () => import("@/pages/ChineseWatch")],
  ["/chinese/95da", () => import("@/pages/ChineseFeed")],
  ["/chinese/video", () => import("@/pages/ChineseWatch")],
  ["/chinese", () => import("@/pages/ChineseFeed")],
  ["/fangsung/video", () => import("@/pages/FangsungWatch")],
  ["/fangsung", () => import("@/pages/ChineseFeed")],
  ["/login", () => import("@/pages/Login")],
  ["/signup", () => import("@/pages/Signup")],
  ["/forgot-password", () => import("@/pages/ForgotPassword")],
  ["/auth/callback", () => import("@/pages/AuthCallback")],
  ["/admin", () => import("@/pages/admin")],
];

/**
 * Prefetch the JS chunk(s) behind a route. No-op on constrained connections —
 * speculative downloads compete with the current page's thumbnails.
 */
export function prefetchRoute(path: string): void {
  if (isConnectionConstrained()) return;
  const imp = ROUTE_IMPORTS.find(([prefix]) => path.startsWith(prefix))?.[1];
  if (imp) imp().catch(() => {});
}

/** Prefetch several routes (deduplicated by their import fn identity). */
export function prefetchRoutes(paths: string[]): void {
  if (isConnectionConstrained()) return;
  const seen = new Set<() => Promise<unknown>>();
  for (const path of paths) {
    const imp = ROUTE_IMPORTS.find(([prefix]) => path.startsWith(prefix))?.[1];
    if (imp && !seen.has(imp)) {
      seen.add(imp);
      imp().catch(() => {});
    }
  }
}