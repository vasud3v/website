# 91porna.com — Deep Reverse-Engineering & Scrape Integration Notes

Date: 2026-12-23 · Status: **verified live** (listing, detail, playback, thumbnail, search all probed with real requests)

## 1. Platform overview

| | |
|---|---|
| Front | Cloudflare (cf-cache-status HIT/MISS, cache TTL 120 s), server-rendered HTML — no SPA framework, no Next/Nuxt data blobs |
| Scrape difficulty | **Low-medium.** Plain GET with desktop Chrome UA works; no cookies, no JS execution needed for listing/detail. Use curl_cffi/scrapling `chrome124` impersonation as a hygiene measure. |
| Main host | `https://91porna.com` (alt: `https://91p.io` short domain; ~200 mirror domains whitelisted in a packed inline script) |
| Video CDN | `yd-jhph-hls.bustvg.cn` (m3u8), `tp*.hfdqcn.cn` (segments + AES keys), thumbs `pic.hfdqcn.cn` + `expose.eisees.com` |
| Player | XGPlayer (`create_player`), HLS AES-128 (`#EXT-X-KEY` per playlist), single rendition per video |
| Sections | 91视频 (video), 日本AV (`/comic/index/av`), 动漫, 短剧 (`/melonshort`), 黑料吃瓜 articles, novels, comics |
| RSS | `/feed/video` (RSS 2.0) and `/feed/atom/video` — good cheap incremental source |

## 2. URL map (verified)

```
Listing   /comic/index/video?category={cat}&page={n}        23 cards/page, page up to 8320
Detail    /comic/index/detail?video_key={id}                numeric id, e.g. 464835
Search    /comic/index/search?keyword={kw}&page={n}         same card markup as listing
AV list   /comic/index/av   ·   /comic/av/relvideo?model={n}&type=theme|tag&order=week
AV detail /comic/index/avdetail?video_key={alphanum}        (different id format, untested)
Playback  POST /api/videos/{id}/playback   body {}  → signed HLS manifest
Watch-log POST /api/home/watch  {video_id, action:start|finish}  (telemetry only)
```

Listing categories: `play, new_update, original, now_hot, month_hot, now_month_hot,
now_month_comment, now_month_collect, hd, ten_minutes, twenty_minutes, max_collect`.

## 3. Listing page data (two independent sources)

1. **schema.org JSON-LD ItemList** — most stable: per item `url`, `name`, `primaryImageOfPage.url`
   (thumb WITHOUT auth_key), `datePublished` (ISO-8601 `+08:00`). The homepage uses the same
   JSON-LD per section (category buckets: now_month_hot, play, new_update, keyword rails).
2. **HTML cards** `<li><div class="video-item">` — adds what JSON-LD lacks:
   - `a[href*="video_key="]` → id
   - lazy thumb: `img[data-src]` (pic.hfdqcn.cn, **auth_key-signed, time-limited**)
   - duration badge `MM:SS` (or `H:MM:SS`)
   - `h2` title, tag links `/comic/index/search?keyword=...` (URL-encoded zh tags)

## 4. Detail page data

- JSON-LD `VideoObject`: `name`, `description`, `duration` (ISO-8601 `PT23M17S`),
  `uploadDate`, `thumbnailUrl` (auth_key-signed), `embedUrl`.
- `<div id="mse" data-video="464835" data-video_tag_name="绿帽,人妻,出轨,…"
  data-video_type_name="默认分类" …>` — canonical zh tag list + zone label.

## 5. Playback (the important part)

```
POST https://91porna.com/api/videos/{id}/playback
Headers: Content-Type: application/json   (Origin/Referer good hygiene)
Body:    {}
→ 200 {"status":1,"data":{
     "mode":1,"manifest_method":"GET","id":"464835",
     "streams":{"main":"https://yd-jhph-hls.bustvg.cn/m3m/<hex>.m3u8?auth_key=<epoch>-065.0.web.<hash>-0-<hash>&v=3&time=0&via=91porna&via_bm=dx",
                "hevc":"","preview":"<same-ish signed URL>"},
     "cdn":{"app":"065","authKey":"x-cdn-auth","authValue":"<token>",
            "m3u8Enabled":true,"otherEnabled":false}},
   "msg":"","req_time":...,"status":1}
```

- **No cookies / login required** (verified logged-out via curl and scrapling).
- `streams.main` is an HLS playlist; segments and the AES-128 key carry their own
  `auth_key` query tokens with an **expiry epoch** (observed ≈ 2 h window).
- CDN requests may want header `x-cdn-auth: <authValue>` (the page JS injects it for
  `.m3u8` XHRs); plain fetch of the m3u8 with just the signed URL also returned 200.
- **Implication:** stored `full_video_url` expires. Store the endpoint path in
  `raw_payload.playback_endpoint` (we do) so a watch-page refresher or a cron can
  re-sign URLs; thumbnails need the same treatment eventually (re-host backfill).

## 6. Obfuscation notes (REA-style evidence)

- Every page carries a dean-Edwards base62 `eval(function(p,a,c,k,e,d)…)` packer.
  Decoded: a mirror-domain whitelist (atob blob, ~200 domains) + the player bootstrap:
  `window.dxPlayback = dxPlayback.start(document.getElementById('mse'),
   function(){ return dxPlayback.request('/api/videos/{id}/playback', {}) }, …)`
  → `create_player({url: streams.main, hevc_url: streams.hevc, poster: …})`.
- `dxPlayback` handles preview/qualify + viewer gating: reads `user_token_v1` cookie for
  watch-reporting only; playback itself worked without it.
- Ad SDK (`ad-sdk-v0.0.7`), SSP trackers, GTM — all ignorable for scraping.

## 7. What was built (this repo)

| File | Purpose |
|---|---|
| `backend/scraper/categories/chinese/sources/porna91.py` | scrapling source module: `scrape_listing`, `scrape_search`, `enrich_detail`, `request_playback`; JSON-LD + card merge parsing; ISO-8601 duration parsing |
| `backend/scraper/categories/chinese/sources/__init__.py` | registered `porna91` in `SOURCES` |
| `backend/scraper/categories/chinese/run_porna91.py` | standalone ingestion runner: page crawl → known-ID dedupe → concurrent detail enrichment → `polish_chinese_record` → `upsert_chinese_videos_batch` (strictly `scraper.chinese_videos`, `source_site='porna91'`), checkpoints in `porna91_checkpoint.json` |
| `backend/scraper/categories/chinese/test_porna91_dry.py` | live dry-run test (writes nothing) |
| `frontend/.../src/hooks/usePorna91Videos.ts` | site-scoped hook over `scraper_get_chinese_videos` with `p_source_site='porna91'` |
| `frontend/.../src/pages/Porna91Feed.tsx` | `/chinese/porna91` feed (section chips = listing categories) |
| `frontend/.../src/components/ChineseCard.tsx` | now takes optional `site` prop for the watch href |
| `frontend/.../src/pages/ChineseFeed.tsx`, `App.tsx`, `useChineseVideos.ts` | registered `porna91` site + `/chinese/porna91/video/:id` route (reuses `ChineseWatch`) |

Run: `python backend/scraper/categories/chinese/run_porna91.py --pages 2 --category new_update`
Dry test: `python backend/scraper/categories/chinese/test_porna91_dry.py`

## 8. Known gaps / next steps

1. **AV section** (`/comic/index/av`, `/comic/index/avdetail?video_key=<alphanum>`) not
   analyzed — different id format; playback endpoint for AV likely differs.
2. **Thumbnail & stream URL expiry — SOLVED for thumbnails (2026-12-23):** thumbs on
   expose.eisees.com / pic.hfdqcn.cn carry expiring auth tokens (and unsigned
   expose.eisees.com serves 0 bytes). The SAME path is served unsigned from
   `new2.hfdqcn.cn` (stable for months — the tanhua911 source relies on it), with a
   smaller `.webp` variant. `porna91.py` rewrites every thumb to
   `new2.hfdqcn.cn/<path>.webp` at scrape time and `backfill_porna91_thumbs.py`
   re-verified all 129 stored rows (129/129 load). Stream URLs: the watch page
   now always plays through the live resolver `/api/porna91/resolve` (Pages
   worker: POST playback → fetch m3u8 → rewrite keys/segments through
   /api/player/stream with bustvg.cn + hfdqcn.cn allowlisted; playback POST
   retried ×3 — the API is occasionally flaky). Verified live end-to-end:
   resolve 200 → key 200 → segment 200 (1.4 MB), 5/5 runs.
3. `scraper_get_chinese_videos` RPC: confirm it actually filters on `p_source_site`
   (the frontend passes it; the 95da feed passes `null` and would also see porna91 rows —
   if isolation matters, tighten the 95da hook to `p_source_site='uxj838238'`).
4. Rate limiting: keep ≥1 s between pages (runner sleeps 1.0–2.5 s), 23 cards/page.
5. Legal/ToS: content is third-party copyrighted; keep to metadata + signed-URL
   playback like the other sources, honor `/comic/index/links?key=removal` & DMCA pages.
