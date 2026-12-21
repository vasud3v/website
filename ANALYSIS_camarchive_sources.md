# Cam Archive sources — structural analysis

Scope: read-only network/DOM analysis on 2026-11-24. No source code or database was changed by this analysis.

## Summary

| URL | Source slug | Catalog size | Card link | Direct video | Isolation |
|---|---|---:|---|---|---|
| `https://hotscopes.net/videos/voyeur-house` | `hotscopesvoyeurhouse` | ~1,274 pages | `/video/<numeric-id>/<slug>` | Sometimes; many dead lockers | own table/RPCs |
| `https://reallifecam.to/videos` | `reallifecamto` | ~560 pages | `/video/<numeric-id>/<slug>` | Yes, reliable | own table/RPCs |
| `https://hotscopes.net/videos/spygasm?o=mr` | `hotscopesspygasm` | ~15 pages | `/video/<numeric-id>/<slug>` | Sometimes; many dead lockers | own table/RPCs |
| `https://hotscopes.net/videos/reallifecam?o=mr` | `hotscopesreallifecam` | ~943 pages | `/video/<numeric-id>/<slug>` | Sometimes; many dead lockers | own table/RPCs |

All four are AVS-style PHP tube catalogs with similar templates and overlapping performer/clip themes, but they are **not one canonical catalog**. Numeric IDs collide across domains with different content, there are no cross-domain canonical tags, and each site has its own player/locker chain. They must therefore be stored per source with key `(source_site, source_post_id)` and no cross-site dedupe.

## Common listing structure

- Server-rendered HTML, no AJAX/infinite scroll.
- Pagination is `?page=N`; the `?o=mr` and category path are preserved.
- Card anchors use `/video/<id>/<slug>`; stable ID is the numeric segment.
- Thumbnails are static raster images under `/media/videos/tmb/<id>/<n>.jpg` (HotScopes images are served from `hotscopes.io`).
- Duration/views are plain text; tags/categories are detail-page only.
- Cloudflare is present but no captcha/challenge was observed for Chrome-impersonated requests.

Page-count observations:
- HotScopes Voyeur House: page links up to **1274**.
- HotScopes SpyGasm (`o=mr`): page links up to **15**.
- HotScopes ReallifeCam (`o=mr`): page links up to **943**.
- reallifecam.to: paginator up to 559, real last content page **560**.

## Detail structure

- Title: `og:title` or visible h4/h1.
- Description/tags: meta description/keywords, `video:tag`, `a.tag`.
- Thumbnail: `og:image`.
- Player: `.video-embedded > iframe[src]`; ad iframes must be skipped.
- Soft-404: invalid IDs redirect to a `notfound` page with no player.

## Player / dead-video handling

Two locker families were observed:

1. **reallifecam.to → clicknplay.to**
   - Embed: `https://clicknplay.to/embed-<12 chars>.html`.
   - Page contains a packed `eval(function(p,a,c,k,e,d)…)` that decodes to a JW Player config with:
     `file: https://playtwo.clicknplay.to/files/<n>/<16 chars>/video.mp4`.
   - Range requests return `206 video/mp4`. TLS verification for `playtwo.clicknplay.to` needs `verify=False` in curl_cffi.
   - Dead signal: 23-byte body `Can't create video code`, or locker death strings such as `File not found` / `Video has been removed`.

2. **HotScopes → local `/embed/<vkey>` → clicknplay/vtube**
   - Local embed wraps a nested locker iframe.
   - Newer IDs often resolve to `playtwo.clicknplay.to` direct MP4s.
   - Older sampled IDs frequently return dead locker pages, nested iframe loops, or no playable source. These are stored as `status='dead'` and hidden by read RPCs.

Proxy policy: direct/locker hosts should use the existing proxy chain (`DOODSTREAM_PROXY_URL`, `SCRAPER_PROXY_URL`, `PROXY_URL`, `RESIDENTIAL_PROXY`, then `GLOBAL_PROXY_POOL`) when egress is from India. The locker host regex is extended with `clicknplay`, `playtwo`, and `vtube`.

## Isolation decision

Create four separate tables and RPC families:

- `scraper.hotscopesvoyeurhouse_videos`
- `scraper.hotscopesspygasm_videos`
- `scraper.hotscopesreallifecam_videos`
- `scraper.reallifecamto_videos`

Each has `UNIQUE (source_site, source_post_id)`, RLS, dead-row quarantine fields, upsert/get/count/by-id/mark-dead RPCs, and no fallback to any other category table. Frontend exposes them under one Cam Archive category with per-source sections and isolated routes.

A fuller source-specific report for reallifecam.to is in `ANALYSIS_reallifecam_to.md`.
