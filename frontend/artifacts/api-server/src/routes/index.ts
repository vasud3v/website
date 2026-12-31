import { Router, type IRouter } from "express";
import healthRouter from "./health.js";import recordingsRouter from "./recordings.js";
import performersRouter from "./performers.js";
import tagsRouter from "./tags.js";
import statsRouter from "./stats.js";
import reactionsRouter from "./reactions.js";
import commentsRouter from "./comments.js";
import requestsRouter from "./requests.js";
import userRouter from "./user.js";
import cacheAdminRouter from "./cache-admin.js";
import adminRouter from "./admin.js";
import searchRouter from "./search.js";
import mediaProxyRouter from "./media-proxy.js";
import cacheWarmRouter from "./cache-warm.js";
import viewsRouter from "./views.js";
import rumRouter from "./rum.js";
import premiumRouter from "./premium.js";
import hotRouter from "./hot.js";
import adminAdsRouter from "./admin-ads.js";
import stripcashRouter from "./stripcash.js";
import sitemapRouter from "./sitemap.js";
import contentRemovalRouter from "./content-removal.js";
import playerRouter from "./player.js";
import clipsRouter from "./clips.js";
import clipDiscoveryRouter from "./clip-discovery.js";
import clipLikesRouter from "./clip-likes.js";
import clipModerationRouter from "./clip-moderation.js";

// NOTE: the live-stream (`/api/live/*`) + media-proxy API used in production is
// implemented in `frontend/artifacts/video-archive/public/_worker.js` (Cloudflare
// Pages Function), NOT here. The server-side remux/live code was removed from
// this legacy Express monolith to avoid re-optimizing a path that doesn't run.
// See that worker for the catalogue, resolve, thumbnails and edge media cache.

const router: IRouter = Router();
router.use(healthRouter);
router.use(recordingsRouter);
router.use(performersRouter);
router.use(tagsRouter);
router.use(statsRouter);
router.use(reactionsRouter);
router.use(commentsRouter);
router.use(requestsRouter);
router.use(userRouter);
router.use(cacheAdminRouter);
router.use(adminRouter);
router.use(searchRouter);
router.use(mediaProxyRouter);
router.use(cacheWarmRouter);
router.use(viewsRouter);
router.use(rumRouter);
router.use(premiumRouter);
router.use(hotRouter);
router.use(adminAdsRouter);
router.use(stripcashRouter);
router.use(sitemapRouter);
router.use(contentRemovalRouter);
router.use(playerRouter);
router.use(clipsRouter);
router.use(clipDiscoveryRouter);
router.use(clipLikesRouter);
router.use(clipModerationRouter);
export default router;
