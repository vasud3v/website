# Deep technical analysis — `https://reallifecam.to/videos`

**Scope:** read-only network/DOM analysis only. No source code, schema, DB, or repository files were changed; nothing was pushed.  
**Date of capture:** 2026-11-24 (HTTP `cf-ray` values show edge `SIN`).  
**Environment used:** `chuglii-scraper-repo\scraper\.venv\Scripts\python.exe` (Python 3.13.15), `curl_cffi 0.17.0` with `impersonate="chrome"`, BeautifulSoup 4.15.0 + lxml, plus targeted reads of the vendored `scraper` adapters for naming conventions.

---

## 1. Executive summary

- `GET https://reallifecam.to/videos` returns **HTTP 200**, **no redirects**, final URL unchanged. Cloudflare is in front (`server: cloudflare`, `cf-cache-status: DYNAMIC`, `cf-ray …-SIN`) but **no challenge/captcha** and no `cf-mitigated` header for both Chrome-impersonated and non-impersonated curl_cffi requests. The app sets an `AVS=<hex>` session cookie; `content-location: videos.php` confirms the pretty URL maps to `videos.php`.
- Listings are **server-rendered**, no AJAX/infinite scroll. **36 cards/page**, **20,131 total videos**, paginator advertises pages 1–**559**, but the real final content page is **560** (7 cards); `?page=561` silently serves the last page, `?page=0` serves page 1.
- Stable ID is the **numeric ID in `/video/<id>/<slug>`**. Thumbnail URL and `img id="rotate_<id>_…"` repeat it. This ID namespace is **distinct** from Voyeur House / reallifecams.net random IDs and from hotscopes numeric IDs despite overlapping content.
- Detail pages have **no `<h1>`**. Title comes from `meta[property=og:title]` / `h4:has(i.fa-play-circle)`. Player is `div.video-embedded > iframe[src]`; all 25 sampled details used **clicknplay.to** (`/embed-<12 chars>.html`). Ad iframes (`iframe[data-aa]`) must be ignored.
- Direct MP4 **is resolvable**: the clicknplay embed contains a packed `eval(function(p,a,c,k,e,d)…)` that decodes to `jwplayer(...).setup({file:"https://playtwo.clicknplay.to/files/<1>/<16-char>/video.mp4", …})`. Range requests returned **206 / video/mp4** with full size in `Content-Range` (e.g. 215,574,508 bytes ≈ 206 MiB, 468,963,216 bytes ≈ 447 MiB). No proxy or referer was needed from the current Singapore egress; **TLS verification fails for `playtwo.clicknplay.to` with curl_cffi defaults** (missing issuer) and succeeded with `verify=False`.
- Relationship: all four sites are **AVS-based adult-tube clones with overlapping Reallifecam/Voyeur-House content, but separate catalogs/IDs**. Evidence: ID 22405 is “Leora and Paul quick sex…” on reallifecam.to but “Cleo Guest bedroom sex…” on hotscopes.net; `evideo_vkey` is simply `md5(str(id))[11:31]`, so matching vkeys do **not** imply matching videos. Normalized title overlap: reallifecam.to ↔ hotscopes.net 20 titles, ↔ reallifecams.net 39 titles, ↔ sampled voyeur-house.org 0.
- Proposed slug/table: **`reallifecamto`** and **`scraper.reallifecamto_videos`** (isolated; do not dedupe against `scraper.voyeurhouse_videos`).

---

## 2. HTTP / transport / anti-bot observations

| Check | Result |
|---|---|
| Request | `curl_cffi` Session, `impersonate="chrome"`, default headers, `allow_redirects=True` |
| Status / final URL | `200`, `https://reallifecam.to/videos`, `history=[]` |
| Redirects on normal pages | None (listing pages, detail pages, sort/filter pages) |
| Invalid detail | `/video/999999/nonexistent-video` → **301** → `/notfound/video_missing` → final **200** (soft 404, HTML ≈ 19.8 KB) |
| Cloudflare | `server: cloudflare`, `cf-cache-status: DYNAMIC`, `cf-ray: …-SIN`, `nel`/`report-to` present; **no** `cf-mitigated`, no “Just a moment…” body |
| Cookies | `AVS=21ab…` / `AVS=598f…` (rotates per request); no challenge cookie |
| Encoding / size | `content-encoding: zstd`; decompressed listing HTML **63,276 bytes**; detail **31,710 bytes** |
| Cache headers | `cache-control: no-store, no-cache, must-revalidate`, `pragma: no-cache`, `expires: Thu, 19 Nov 1981…` |
| `content-location` | `videos.php` (PHP app behind pretty URLs) |
| Non-impersonated curl_cffi | Also `200`, same 63,276-byte body — no strict TLS/UA fingerprint gate observed |
| `robots.txt` | 200, text/plain, 232 bytes. Disallows `/siteadmin/`, `/cache/`, `/include/`, `/language/`, `/media/`, `/tmp/`, `/classes/`, `/templates/`, `/scripts/`, `/addons/`, one IP. Listing/detail paths are not disallowed; `/media/` thumbnail fetching is disallowed by robots. |

Representative response headers (listing): `date`, `content-type: text/html; charset=UTF-8`, `server: cloudflare`, `content-location: videos.php`, `vary: negotiate`, `set-cookie: AVS=…`, `last-modified` ≈ request time, `cf-cache-status: DYNAMIC`, `server-timing: cfCacheStatus;desc="DYNAMIC", cfEdge;dur=16-17,cfOrigin;dur=531-654`.

**Anti-bot conclusion:** no active block observed; Cloudflare is reverse-proxy only. Chrome impersonation is still recommended for consistency with the existing scraper stack.

---

## 3. Pagination and query parameters

- URL pattern: `https://reallifecam.to/videos?page=N`.
- 36 items/page; info bar: `Showing 1 to 36 of 20131 videos.` → `Showing 37 to 72 …` → `Showing 20089 to 20124 …` → `Showing 20125 to 20131 …`.
- Paginator links are plain server-rendered `<a href="https://reallifecam.to/videos?page=N">`; no JS/AJAX, no cursor/token, no infinite scroll.
- Max page in paginator: **559**; last page with content: **560** (7 cards). `?page=561` still returns page 560 content (no 404). `?page=0` returns page 1.
- Safe crawl stop: parse the `Showing X to Y of Z videos.` bar and/or `max(href page numbers)` from `a[href*="page="]`, then stop when a page returns **0 cards** or when `Y >= Z`. Using only the paginator max (559) would miss the 7 oldest videos on page 560.

### Query parameters observed

| Param | Values / meaning | Notes |
|---|---|---|
| `page` | integer ≥ 1 | Combined with other filters as `?o=mv&page=2` etc. |
| `o` | `bw` Being Watched, `mr` Most Recent (default), `mv` Most Viewed, `md` Most Commented, `lg` Longest | Changes ordering; paginator preserves `o`. `?o=mv` top item ID 15927 with 386,222 views; `?o=lg` title becomes `Longest Videos - RealLifeCam`. |
| `t` | `a` All, `t` Added Today, `w` Added This Week, `m` Added This Month | Time filter. |
| `type` | `public`, `private` | `?type=public` yields normal cards; `?type=private` returned **0 cards** and a thin 30,472-byte page (login-gated). |

Filter/sort nav labels extracted from `/videos`: `/videos?type=public`, `/videos?type=private`, `/videos?t=a`, `/videos?t=t`, `/videos?t=w`, `/videos?t=m`, `/videos?o=bw`, `/videos?o=mr`, `/videos?o=mv`, `/videos?o=md`, `/videos?o=lg`.

---

## 4. Listing card DOM — exact selectors

There are 37 `div.well.well-sm` elements on page 1: the first is the “Showing …” info box; the other 36 are cards. Use the stricter column-child selector to avoid the info box.

| Field | Selector (CSS) | Example / notes |
|---|---|---|
| Item container | `div.col-sm-6.col-md-4.col-lg-4 > div.well.well-sm` | 36 per page. (`div.well.well-sm` alone includes the info box.) |
| Detail link | `div.well.well-sm > a[href^="/video/"]` | `/video/22405/reallifecam-leora-and-paul-quick-sex-from-behinde-24-11-2026` |
| Stable ID | `re.search(r'/video/(\d+)/', href)` → `22405` | Also in thumbnail `/media/videos/tmb/22405/1.jpg` and `img#rotate_22405_1_1`. Numeric, monotonic-ish with recency (22405 newest, 1 oldest). |
| Slug | `re.search(r'/video/\d+/([^/?#]+)', href)` | Useful as `slug`; not the ID. |
| Title | `span.video-title.title-truncate.m-t-5` | `Reallifecam - Leora and Paul quick sex from behinde 24.11.2026`; identical to `img[alt]`/`img[title]`. |
| Thumbnail | `.thumb-overlay img.img-responsive[src]` | `https://reallifecam.to/media/videos/tmb/22405/1.jpg`. **Only `src` is present** — no `data-src`, `data-echo`, `srcset`. `img id="rotate_<id>_<folder>_<n>"`; page JS declares `max_thumb_folders = "32000"` (rotation pool). |
| Duration | `div.duration` | `12:35` (MM:SS; longest videos can be `29:06` etc.) |
| HD flag | `div.hd-text-icon` | Text `HD`; present on all sampled cards. |
| Views | `div.video-views.pull-left` | `690 views` → strip to int 690. |
| Date/age | `div.video-rating.pull-right.no-rating` | Relative string only: `6 hours ago`, `2 days ago`, `2484 days ago`. No `<time datetime>` on listing. |
| Tags / categories | **Not present on listing cards** | Only on detail page (tags) / global nav (categories). |

Representative first card (condensed):

```html
<div class="col-sm-6 col-md-4 col-lg-4">
  <div class="well well-sm">
    <a href="/video/22405/reallifecam-leora-and-paul-quick-sex-from-behinde-24-11-2026">
      <div class="thumb-overlay">
        <img class="img-responsive" id="rotate_22405_1_1"
             src="https://reallifecam.to/media/videos/tmb/22405/1.jpg"
             alt="Reallifecam - Leora and Paul quick sex from behinde 24.11.2026"
             title="Reallifecam - Leora and Paul quick sex from behinde 24.11.2026">
        <div class="hd-text-icon">HD</div>
        <div class="duration">12:35</div>
      </div>
      <span class="video-title title-truncate m-t-5">Reallifecam - Leora and Paul quick sex from behinde 24.11.2026</span>
    </a>
    <div class="video-views pull-left">690 views</div>
    <div class="video-rating pull-right no-rating">6 hours ago</div>
    <div class="clearfix"></div>
  </div>
</div>
```

Note: a separate `ul.list-group` / `a.list-group-item` block on the right rail contains 89 related-video links with the same `/video/<id>/<slug>` pattern; restrict card scraping to the grid above to avoid duplicates.

---

## 5. Detail page DOM — exact selectors

Sample: `/video/22405/reallifecam-leora-and-paul-quick-sex-from-behinde-24-11-2026` (31,710 bytes).

| Field | Selector / extraction | Example / notes |
|---|---|---|
| Title | `meta[property="og:title"]` (best), fallback `h4:has(i.fa-play-circle)`, then `<title>` | **No `<h1>` exists** (`len(h1)=0`). `<h4><i class="fa fa-play-circle"></i> Reallifecam - Leora and Paul quick sex from behinde 24.11.2026</h4>`. `<title>` appends ` - RealLifeCam`. |
| Description | `div.well > div.m-t-10.overflow-hidden` containing `Description:` | Here it is identical to the title: `Reallifecam - Leora and Paul quick sex from behinde 24.11.2026`. |
| Tags | `a.tag[href^="/search/videos?search_query="]` and/or `meta[property="video:tag"]` | `Reallifecam, Leora, and, Paul, quick, sex, from, behinde, 24, 11, 2026` (11 tokens). `meta[name=keywords]` duplicates the same list; includes stopwords/numbers — filter if needed. |
| Categories | **No category breadcrumb/list on detail page** | Only global `/categories` nav; use default category (e.g. `reallifecam`) or derive from title/URL. |
| Date / views | `div.well div.big-views span` (first span = age, second = views) | `6 hours ago`, `690`. Relative only; no `datetime` attribute. |
| Uploader | `div.well a[href^="/user/"] span` | `RLCTO` (`/user/RLCTO`, avatar `/media/users/35834.jpg`). |
| Thumbnail / og:image | `meta[property="og:image"]` | `https://reallifecam.to/media/videos/tmb/22405/1.jpg` (same as card `src`). |
| og:url | `meta[property="og:url"]` | Self URL — no cross-domain canonical. |
| Player | **`div.video-embedded > iframe[src]`** | `https://clicknplay.to/embed-ho334vx7k66y.html`. Must skip the ad iframe `iframe[data-aa]` (`//acceptable.a-ads.com/2051503?…`). |
| Local embed key | JS `var evideo_vkey = "…";` | `bb8f905ee2ffd179cc46`; equals `md5(str(id))[11:31]` (see §8). |
| Related videos | `div.well.well-sm.m-b-0.m-t-20 a[href^="/video/"]` | 8–9 cards in a 4-column grid. |

Detail HTML fragment around the player:

```html
<script> … var video_width="640"; var video_height="360";
var evideo_vkey="bb8f905ee2ffd179cc46"; … </script>
<div class="container">
  <div class="pull-left"><h4><i class="fa fa-play-circle"></i> Reallifecam - … 24.11.2026</h4></div>
  <hr><div class="clearfix"></div>
  <div class="video-embedded">
    <iframe src="https://clicknplay.to/embed-ho334vx7k66y.html" scrolling="no" frameborder="0"
            width="100%" height="100%" allowfullscreen="true" webkitallowfullscreen="true"
            mozallowfullscreen="true"></iframe>
  </div>
  <div class="well">
    <div class="pull-right big-views hidden-xs"><span class="text-white">6 hours ago</span>, <span class="text-white">690</span> views</div>
    <div class="m-t-10 overflow-hidden"><i class="fa fa-info-circle"></i> <b>Description:</b> …</div>
    <div class="m-t-10 overflow-hidden"><i class="fa fa-tags"></i> <b>Tags:</b> <a class="tag" href="/search/videos?search_query=Reallifecam">Reallifecam</a>, …</div>
  </div>
</div>
```

**Date handling:** no explicit date field; prefer parsing `DD.MM.YYYY` from the title for `published_at`, with relative age (`6 hours ago`, `2 days ago`) as fallback/override at scrape time.

---

## 6. Player / direct MP4 resolution

Embed page `https://clicknplay.to/embed-ho334vx7k66y.html` (9,864 bytes, HTTP 200, Cloudflare, `lang=english` cookie, `<title>` absent) contains:

```html
<div id="player_code">
  <span id='flvplayer'></span>
  <script src='/player/jw8/jwplayer.js'></script>
  <script src='https://clicknplay.to/player/jw8/provider.html5.js'></script>
  <script>jwplayer.key="…";</script>
  <script>eval(function(p,a,c,k,e,d){…}('z("y").x({d:"3://c.2.1/b/7/a/9.8",…}',36,36,'|to|clicknplay|https|…'.split('|')))</script>
</div>
```

Decoding the standard Dean-Edwards packer (`base36` token replacement over `k = '…'.split('|')`) yields:

```js
jwplayer("flvplayer").setup({
  file: "https://playtwo.clicknplay.to/files/6/wylxcl6n9qxyt7/video.mp4",
  image: "https://clicknplay.to/imgs/brg4.jpg",
  duration: "0", provider: "http", width: "100%", height: "100%",
  modes: [{type:"html5", config:{file:'https://playtwo.clicknplay.to/files/6/wylxcl6n9qxyt7/video.mp4', provider:'http'}}, {type:"download"}],
  …
});
```

Verified decoded direct URLs (all from sampled reallifecam.to IDs):

| Detail ID | clicknplay embed | Direct MP4 |
|---|---|---|
| 22405 | `embed-ho334vx7k66y.html` | `https://playtwo.clicknplay.to/files/6/wylxcl6n9qxyt7/video.mp4` |
| 22405 (hotscopes collision, different title) | `embed-9pe1zuu842dn.html` | dead — `Can't create video code` |
| 43 | `embed-7pki4cl4b72g.html` | `https://playtwo.clicknplay.to/files/2/k72a05dom6ylox/video.mp4` |
| 7 | `embed-qrw11ze24x3x.html` | `https://playtwo.clicknplay.to/files/1/fby25h28fti5k6/video.mp4` |
| 39 | `embed-5bpmvoqmbcny.html` | `https://playtwo.clicknplay.to/files/6/77gpj5dsma89es/video.mp4` |
| 3 | `embed-qau3a463uhej.html` | `https://playtwo.clicknplay.to/files/8/2ppk6326ee4shn/video.mp4` |
| 15927 | `embed-g6ttvrqymccs.html` | `https://playtwo.clicknplay.to/files/9/4a32o3uaiptk32/video.mp4` |
| 19278 | `embed-5dboj5csjexb.html` | `https://playtwo.clicknplay.to/files/2/f2szpaunoe2eqf/video.mp4` |

**HEAD/Range results** (curl_cffi chrome, `Range: bytes=0-1023`):

- `206`, `content-type: video/mp4`, `content-range: bytes 0-1023/215574508`, first bytes `\x00\x00\x00 ftypisom…` for ID 22405 (≈ 206 MiB).
- `206`, `bytes 0-1023/468963216`, `ftypmp42…` for ID 43 (≈ 447 MiB).
- `server: Apache/2.4.6 (CentOS) OpenSSL/1.0.2k-fips`, no Cloudflare on the media host, no redirect, no referer required.
- Direct files are **very large** (100s of MiB); prefer range requests / embed fallback rather than full downloads.

**TLS caveat:** with curl_cffi's default CA bundle, `playtwo.clicknplay.to` raised `CertificateVerifyError` (“unable to get local issuer certificate”, curl code 60). With `verify=False` (or an updated CA bundle containing the missing intermediate) the same URLs work. The embed pages on `clicknplay.to` itself verify normally.

### Dead / removed signals

- Detail soft-404: 301 → `/notfound/video_missing` (final 200, no `div.video-embedded`).
- Missing player iframe in detail HTML.
- clicknplay embed returning tiny body `Can't create video code` (23 bytes, HTTP 200).
- Typical locker death strings: `File not found`, `Video has been removed`, `No longer available`, `Video is not available`, `error 404`, `owner of this video` (same markers used by the existing Voyeur House adapter).
- clicknplay embed that still returns the packed `jwplayer.setup({file:…})` should be treated as live; validate with a 1-byte Range request before marking active, since dead locker pages can still answer 200.

---

## 7. Embed hosts observed

Sampled 25 detail pages across newest, older, and most-viewed listings: **25/25 used `clicknplay.to`** as the player iframe. No direct `<video>`/`<source>`, no `.m3u8`, no Doodstream host on reallifecam.to itself.

Related sites in the same network use additional lockers:

- hotscopes.net detail ID 23730 → `https://vtube.to/embed-hqz3xkxzvmyf.html` → redirect to `vtube.network/embed-…` → nested `vtube.to/embed-…`.
- hotscopes.net local AVS embed → `https://hotscopes.io/embed/<vkey>` → wraps `clicknplay.to/embed-…`.
- voyeur-house.org → `https://video.reallifecams.net/watchvh.php?id=<base64url-ish title>` (existing adapter resolves `video%2fvh%2f…` MP4 paths from that page).

`clicknplay.to`, `vtube.to`, and `playtwo.clicknplay.to` use the same Doodstream-style locker pattern (`/embed-<12 chars>.html`, packed JW Player JS, `/files/<n>/<16 chars>/video.mp4`), but **they are not matched by the scraper's current `DOOD_HOST_RE`** (`dood|d000d|doodstream|ds2play|bysezejataos`). Extend that regex if a proxy fallback is desired for these hosts.

---

## 8. Relationship to Voyeur House / hotscopes / reallifecams.net

All four are AVS-style PHP tube sites with similar templates and overlapping “Reallifecam / Voyeur House” content, but **they are not one canonical catalog**.

| Site | Template / URL scheme | Thumbnails | Player | Observed catalog |
|---|---|---|---|---|
| **reallifecam.to** | `templates/frontend/dark-magenta`; `/video/<numeric id>/<slug>`; `base_url=https://reallifecam.to` | `/media/videos/tmb/<id>/1.jpg` | clicknplay.to iframe | 20,131 videos, IDs 1–22405 |
| **hotscopes.net** (canonical host in page JS/images: `hotscopes.io`) | newer custom theme; `/video/<numeric id>/<slug>` | `/media/videos/tmb/<id>/1.jpg` on `hotscopes.io` | local `/embed/<vkey>` wrapping clicknplay/vtube | Own numeric namespace; sampled homepage featured 2021–2022 IDs (e.g. 23730) |
| **reallifecams.net** | AVS `templates/apollo`; `<slug>-<date>-video_<10-char id>.html` | `/uploads/thumbs/<id>-1.jpg` (lazy `data-echo`) | AVS/locker embeds, historically `video.reallifecams.net` | Own random-ID namespace |
| **voyeur-house.org** | AVS `templates/apollo`; `<slug>-video_<10-char id>.html` | `/uploads/thumbs/<id>-1.jpg` (`data-echo`) | `video.reallifecams.net/watchvh.php?id=…` | Own random-ID namespace, mostly Voyeur-House-branded titles |

### Evidence of distinct canonical sources

1. **ID collision with different content.** Both reallifecam.to and hotscopes.net have numeric ID `22405`, but:
   - reallifecam.to: `Reallifecam - Leora and Paul quick sex from behinde 24.11.2026`
   - hotscopes.net/hotscopes.io: `Voyeur-House - Cleo Guest bedroom sex 26 Aug Cam 2` (share URL `/video/22405/voyeur-house-cleo-guest-bedroom-sex-26-aug-cam-2`), with a different/dead clicknplay code.
2. **`evideo_vkey` is not identity.** `md5("22405") = 652f0b0cdadbb8f905ee2ffd179cc465`; both sites show `bb8f905ee2ffd179cc46` = `md5(str(id))[11:31]`. Likewise `md5("23730") = f87b7d1f666a0a1d86568485a520bffa` → `a0a1d86568485a520bff`. Identical vkeys across sites are a hash-of-ID artifact, not shared video content.
3. **Title overlap without ID overlap.** Normalized (lowercase, alphanumeric) comparison of sampled titles:
   - reallifecam.to ↔ hotscopes.net: **20** shared titles (e.g. `reallifecam adelina and markus hot blowjob in bedroom 24 11 2026`, `sinfuldeeds … 22 11 2026`).
   - reallifecam.to ↔ reallifecams.net: **39** shared titles.
   - hotscopes.net ↔ reallifecams.net: 19 exact titles.
   - reallifecam.to ↔ sampled voyeur-house.org new videos: **0** (different content slice, though both are voyeur content).
   These are the *same underlying clips/titles* redistributed with **different IDs and different embeds**.
4. **No cross-domain canonical tags.** No `<link rel="canonical">` on reallifecam.to listing/detail, hotscopes, reallifecams.net, or voyeur-house.org pages; `og:url` is self-referential on reallifecam.to.
5. **Different templates/storage.** `dark-magenta` + `/media/videos/tmb/` vs AVS `apollo` + `/uploads/thumbs/` vs hotscopes' newer theme; different player stacks (clicknplay-only vs local `/embed/<vkey>` + vtube + `video.reallifecams.net/watchvh.php`).

**Conclusion:** reallifecam.to is a **distinct canonical source/catalog** for ingestion purposes. It shares themes, titles, and locker infrastructure with the others, but reusing another site's `source_post_id` (e.g. Voyeur House's `9yddlm1hm` or hotscopes' numeric IDs) would mis-key records.

---

## 9. Source slug and proposed DB table

- **Concise source code slug:** `reallifecamto` (matches domain and existing `voyeurhouseorg` style).
- **Proposed isolated table:** `scraper.reallifecamto_videos`.
- **Proposed RPC names (if implemented later):** `scraper_upsert_reallifecamto_videos`, `scraper_get_reallifecamto_videos`.
- **Natural key:** `(source_site, source_post_id)` with `source_site='reallifecamto'` and `source_post_id='22405'` (string form of the numeric ID).
- **Default category:** `["reallifecam"]` (detail pages have tags but no category taxonomy).
- Keep this table separate from `scraper.voyeurhouse_videos` because IDs are incompatible (numeric vs random alphanumeric) and the existing Voyeur House isolation explicitly forbids cross-category dedupe.

---

## 10. Proxy needs / direct MP4 feasibility

- **Listing/detail crawl:** no proxy required from the observed Singapore egress; Cloudflare is not challenging. Chrome impersonation is sufficient. No configured proxy env vars were found in the workspace (`NO_PROXY` only; `GLOBAL_PROXY_POOL` has no harvested proxies by default).
- **Media host `playtwo.clicknplay.to`:** works without proxy and without `Referer` from this egress; TLS verification needs `verify=False` (or a CA bundle with the missing intermediate). If the deployment egresses from India, apply the same proxy policy used for Doodstream-family lockers (`DOODSTREAM_PROXY_URL` / `SCRAPER_PROXY_URL` / `PROXY_URL` / `RESIDENTIAL_PROXY` → `GLOBAL_PROXY_POOL.get_proxy()`), and add `clicknplay.to`, `playtwo.clicknplay.to`, `vtube.to`, `vtube.network` to the proxy-trigger host regex.
- **Direct MP4 resolution:** yes — deobfuscate the embed's packed JS and extract `file:"https://playtwo.clicknplay.to/files/<n>/<16 chars>/video.mp4"`. Validate with `Range: bytes=0-0` and expect `206` + `video/mp4`. Do not assume `.mp4` string presence alone: the same locker returns 23-byte `Can't create video code` pages for dead items.
- **Storage/UX warning:** files are huge (observed ~206 MiB and ~447 MiB). Prefer keeping `full_video_url` + `embed_url` and streaming/range requests rather than bulk downloads.

---

## 11. Suggested extraction order (for a future adapter)

1. Fetch `/videos?page=N` (Chrome impersonation, `Referer` site root). Parse `Showing … of …` for `total`, `max_page = max(content_page_from_Y, paginator_max)`.
2. For each `div.col-sm-6.col-md-4.col-lg-4 > div.well.well-sm`: extract ID from `a[href^="/video/"]`, title, `img[src]`, `.duration`, `.video-views`, `.video-rating`, `.hd-text-icon`. Skip any duplicate ID.
3. Detail: `meta[property=og:title]` / `h4:has(i.fa-play-circle)`, description text, `a.tag` + `meta[property=video:tag]` (filter stopwords/numeric tokens), og:image, age/views from `.big-views`. Detect `/notfound/video_missing` final URL → dead.
4. Player: `div.video-embedded > iframe[src]` (ignore `iframe[data-aa]`). Store as `embed_url`, `video_mime_type='embed/iframe'` initially.
5. Resolve embed: fetch, reject dead markers/tiny bodies, unpack `eval(function(p,a,c,k,e,d)…)`, extract `file:`. On success set `full_video_url`, `video_mime_type='video/mp4'`, `servers=[{type:'direct_mp4', url:…}, {type:'iframe', url:embed_url}]`.
6. Polish: `published_at` from `DD.MM.YYYY` in title (fallback relative age), `duration_seconds` from MM:SS, `views_count` from `N views`, `categories=['reallifecam']`, `source_site='reallifecamto'`.

---

## 12. Limitations / caveats

- Sampling was limited to 25 detail pages and 7 listing requests; all observed players were clicknplay.to, but older/unvisited items may use other lockers (vtube.to was seen on hotscopes, not on reallifecam.to samples).
- Date is relative-only in the DOM; absolute `published_at` derived from title dates should be treated as inferred.
- No India-proxy was configured, so India-specific geo-blocking for clicknplay/playtwo could not be empirically tested; proxy advice is precautionary based on the Doodstream-family pattern.
- `verify=False` was used only for read-only HEAD/Range checks on `playtwo.clicknplay.to`; no production scraper setting was changed.
- All artifacts (HTML captures, scratch scripts, JSON samples) were written under `C:\Users\basud\AppData\Local\Temp\opencode\` only; no workspace source/DB files were modified.
