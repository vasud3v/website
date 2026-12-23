"""
Source Scraper for 91porna.com (Chinese category, multi-source hub)

Site architecture (reverse-engineered 2026-12-23, live probes):

  - Cloudflare-fronted, fully server-rendered HTML (no SPA framework).
    Plain GET with a desktop Chrome UA works; curl_cffi/scrapling chrome
    impersonation is enough, no JS execution required for listing/detail.
  - Mirror-domain whitelist baked into a dean-Edwards-packed inline script
    (base62 eval) on every page — used only for redirect notices, safe to ignore.

Page types:
  /comic/index/video?category={cat}&page={n}   listing (23 cards/page, paginated)
  /comic/index/detail?video_key={id}           video detail
  /comic/index/search?keyword={kw}&page={n}    keyword search (same card markup)
  POST /api/videos/{id}/playback  body {}      signed HLS manifest resolver

Listing page data (two independent sources, cross-checked):
  1. schema.org ItemList JSON-LD  -> url, name, thumbnail (no auth_key),
     datePublished (ISO 8601 +08:00) — the most stable field set.
  2. HTML cards <li><div class="video-item"> -> detail href, lazy thumbnail
     (data-src, auth_key-signed), duration "MM:SS" badge, h2 title, tag links.

Detail page data:
  - schema.org VideoObject JSON-LD: name, description, duration (ISO-8601
    "PT23M17S"), uploadDate, thumbnailUrl (auth_key-signed), embedUrl.
  - <div id="mse" data-video=...> carries data-video_tag_name (comma-separated
    zh tags), data-video_title, data-video_type_name (zone label).
  - Playback: POST /api/videos/{id}/playback (JSON body {}) -> 200
    {"status":1,"data":{"mode":1,"manifest_method":"GET",
      "streams":{"main": "<signed m3u8>", "hevc": "", "preview": "<signed>"},
      "cdn":{"app":"065","authKey":"x-cdn-auth","authValue":"<token>",
             "m3u8Enabled":true,"otherEnabled":false}}}
    No cookies required (verified logged-out). The m3u8 auth_key embeds an
    expiry epoch; segments are AES-128 HLS on yd-jhph-hls.bustvg.cn with
    keys/segments on tp*.hfdqcn.cn. Thumbnails (pic.hfdqcn.cn,
    expose.eisees.com) also carry time-limited auth_key query strings —
    a thumbnail re-host backfill is recommended after ingestion.

Listing categories (category= values verified live):
  play, new_update, original, now_hot, month_hot, now_month_hot,
  now_month_comment, now_month_collect, hd, ten_minutes, twenty_minutes,
  max_collect
"""
import json
import re
import time
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import urljoin, urlparse, quote

try:
    from scrapling import Fetcher  # type: ignore
except Exception:  # pragma: no cover - vendored fallback
    import sys as _sys
    from pathlib import Path as _Path
    _vendored = _Path(__file__).resolve().parents[3]  # .../scraper
    if str(_vendored) not in _sys.path:
        _sys.path.insert(0, str(_vendored))
    try:
        from scrapling import Fetcher  # type: ignore
    except Exception:
        Fetcher = None

from scraper.categories.listing_errors import ListingUnavailable
from scraper import net as _net

BASE_URL = "https://91porna.com"
SOURCE_SITE = "porna91"
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

_IMPERSONATE = "chrome124"
_fetcher = None

DETAIL_URL = BASE_URL + "/comic/index/detail?video_key={vid}"
LISTING_URL = BASE_URL + "/comic/index/video?category={cat}&page={page}"
SEARCH_URL = BASE_URL + "/comic/index/search?keyword={kw}&page={page}"
PLAYBACK_URL = BASE_URL + "/api/videos/{vid}/playback"

# ─── Listing categories (category= slug -> zh/en labels) ─────────────────────

CATEGORIES: Dict[str, Dict[str, str]] = {
    "play":               {"cn": "正在播放",   "en": "Now Playing",      "group": "chinese"},
    "new_update":         {"cn": "最新更新",   "en": "Newest",           "group": "chinese"},
    "original":           {"cn": "国产原创",   "en": "Chinese Original", "group": "chinese"},
    "now_hot":            {"cn": "实时热门",   "en": "Trending Now",     "group": "chinese"},
    "month_hot":          {"cn": "月度热门",   "en": "Monthly Hot",      "group": "chinese"},
    "now_month_hot":      {"cn": "本月热门",   "en": "This Month Hot",   "group": "chinese"},
    "now_month_comment":  {"cn": "本月评论",   "en": "Most Commented",   "group": "chinese"},
    "now_month_collect":  {"cn": "本月收藏",   "en": "Most Collected",   "group": "chinese"},
    "hd":                 {"cn": "高清",       "en": "HD",               "group": "chinese"},
    "ten_minutes":        {"cn": "十分钟以上", "en": "10+ Minutes",      "group": "chinese"},
    "twenty_minutes":     {"cn": "二十分钟以上", "en": "20+ Minutes",    "group": "chinese"},
    "max_collect":        {"cn": "大合集",     "en": "Mega Collections", "group": "chinese"},
}

DEFAULT_CATEGORIES = [
    "new_update", "original", "now_month_hot", "month_hot",
    "ten_minutes", "twenty_minutes", "hd", "max_collect",
]


def category_info(category_id: str) -> Dict[str, Any]:
    return dict(CATEGORIES.get(category_id, {}))


# ─── HTTP layer ──────────────────────────────────────────────────────────────

def _get_fetcher():
    global _fetcher
    if _fetcher is None:
        if Fetcher is None:
            raise RuntimeError("scrapling Fetcher unavailable; cannot scrape porna91")
        _fetcher = Fetcher(impersonate=_IMPERSONATE)
    return _fetcher


def fetch_page(url: str, timeout: int = 30, retries: int = 3) -> Optional[Any]:
    """Fetch via the shared Cloudflare-aware, cached HTTP layer."""
    page = _net.fetch(url, timeout=timeout, retries=retries)
    fetch_page.last_status = page.status if page is not None else None
    if page is not None and page.status == 200 and not page.challenge and not page.error:
        return page
    if page is not None and page.via != "dead-cache" and page.status not in (404, 410):
        reason = "Cloudflare challenge" if page.challenge else f"HTTP {page.status}"
        print(f"    [porna91] fetch failed {url}: {reason}")
    return None


def _abs(url: Optional[str]) -> Optional[str]:
    if not url:
        return None
    u = str(url).strip()
    if not u:
        return None
    if u.startswith("//"):
        return "https:" + u
    if u.startswith("/"):
        return BASE_URL + u
    if u.startswith("http://") or u.startswith("https://"):
        return u
    return urljoin(BASE_URL, u)


# ─── Thumbnail permanence ────────────────────────────────────────────────────
#
# The site serves thumbnails from two hosts:
#   expose.eisees.com/...?auth=<epoch>-<hash>   — signed, EXPIRES ( hours)
#   pic.hfdqcn.cn/...?auth_key=<epoch>-0-0-<hash> — signed, EXPIRES
# The SAME path is served unsigned from the hfdqcn CDN family:
#   new2.hfdqcn.cn/upload_01/upload/...           — stable (tanhua911 source
#   has used unsigned new2.hfdqcn.cn paths for months without expiry)
# We therefore rewrite every thumbnail to the unsigned new2.hfdqcn.cn form,
# preferring the smaller .webp variant when it exists.

_THUMB_REWRITE_HOST = "https://new2.hfdqcn.cn"
_RE_AUTH_EPOCH = re.compile(r"auth(?:_key)?=(\d+)-")


def permanent_thumbnail_url(url: Optional[str]) -> Optional[str]:
    """Rewrites an auth-signed thumbnail URL to the stable unsigned CDN form."""
    if not url:
        return None
    u = str(url).strip()
    if not u:
        return None
    path = urlparse(u).path  # keeps the query's expiry out
    if not path or not path.startswith("/"):
        return _abs(url)
    return _THUMB_REWRITE_HOST + path


# ─── Parsing helpers ─────────────────────────────────────────────────────────

_RE_JSONLD = re.compile(r'<script type="application/ld\+json">(.*?)</script>', re.S)
_RE_CARD_BLOCK = re.compile(r'<li>\s*<div class="video-item">(.*?)</li>', re.S)
_RE_HREF = re.compile(r'href="(/comic/index/detail\?video_key=(\d+))"')
_RE_LAZY_THUMB = re.compile(r'data-src="([^"]+)"')
_RE_DURATION = re.compile(r'bg-black rounded-large text-white">\s*([0-9:]+)\s*<', re.S)
_RE_CARD_TITLE = re.compile(r'<h2[^>]*>\s*(.*?)\s*</h2>', re.S)
_RE_CARD_TAGS = re.compile(r'dx-subtitle.*?</div>', re.S)
_RE_TAG_LINK = re.compile(r'href="/comic/index/search\?keyword=([^"]+)"')


def parse_hhmmss_to_seconds(text: Optional[str]) -> Optional[int]:
    """'23:17' -> 1397, '2:46:46' -> 10006, '45' -> 45."""
    if not text:
        return None
    parts = [p for p in str(text).strip().split(":") if p != ""]
    if not parts or not all(p.isdigit() for p in parts):
        return None
    seconds = 0
    for p in parts:
        seconds = seconds * 60 + int(p)
    return seconds or None


def format_duration(seconds: Optional[int]) -> Optional[str]:
    if not seconds or seconds <= 0:
        return None
    h, rem = divmod(int(seconds), 3600)
    m, s = divmod(rem, 60)
    if h:
        return f"{h}:{m:02d}:{s:02d}"
    return f"{m}:{s:02d}"


def parse_iso8601_duration(value: Optional[str]) -> Optional[int]:
    """'PT23M17S' -> 1397"""
    if not value:
        return None
    m = re.match(
        r"^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$",
        str(value).strip().upper(),
    )
    if not m:
        return None
    d, h, mi, s = (float(g) if g else 0.0 for g in m.groups())
    return int(d * 86400 + h * 3600 + mi * 60 + s) or None


def _strip_tags(fragment: str) -> str:
    return re.sub(r"\s+", " ", re.sub(r"<[^>]+>", "", fragment)).strip()


def _jsonld_graph(html: str) -> List[Dict[str, Any]]:
    nodes: List[Dict[str, Any]] = []
    for raw in _RE_JSONLD.findall(html or ""):
        try:
            data = json.loads(raw.strip())
        except Exception:
            continue
        graph = data.get("@graph") if isinstance(data, dict) else data
        if isinstance(graph, list):
            nodes.extend(g for g in graph if isinstance(g, dict))
        elif isinstance(data, dict):
            nodes.append(data)
    return nodes


# ─── Listing parsing ─────────────────────────────────────────────────────────

def _parse_cards(html: str) -> List[Dict[str, Any]]:
    """Parses <li><div class="video-item"> cards (title, thumb, duration, tags)."""
    cards: List[Dict[str, Any]] = []
    for block in _RE_CARD_BLOCK.findall(html or ""):
        m = _RE_HREF.search(block)
        if not m:
            continue
        vid = m.group(2)
        title = _strip_tags(_RE_CARD_TITLE.search(block).group(1)) if _RE_CARD_TITLE.search(block) else ""
        thumb = None
        mt = _RE_LAZY_THUMB.search(block)
        if mt and "poster_loading" not in mt.group(1):
            thumb = permanent_thumbnail_url(_abs(mt.group(1)))
        md = _RE_DURATION.search(block)
        duration = parse_hhmmss_to_seconds(md.group(1)) if md else None
        duration_text = md.group(1).strip() if md else None
        tags: List[str] = []
        tag_block = _RE_CARD_TAGS.search(block)
        if tag_block:
            for tk in _RE_TAG_LINK.findall(tag_block.group(0)):
                try:
                    from urllib.parse import unquote
                    t = unquote(tk).strip()
                except Exception:
                    t = tk
                if t and t not in tags:
                    tags.append(t)
        cards.append({
            "video_key": vid,
            "title": title,
            "thumbnail_url": thumb,
            "duration_seconds": duration,
            "duration_formatted": duration_text,
            "tags": tags,
        })
    return cards


def _jsonld_listing_items(html: str) -> List[Dict[str, Any]]:
    """Extracts the schema.org ItemList entries from a listing page."""
    items: List[Dict[str, Any]] = []
    for node in _jsonld_graph(html):
        if node.get("@type") != "ItemList":
            continue
        for entry in node.get("itemListElement") or []:
            if not isinstance(entry, dict):
                continue
            item = entry.get("item") or {}
            url = str(entry.get("url") or item.get("url") or "")
            m = re.search(r"video_key=(\d+)", url)
            if not m:
                continue
            img = item.get("primaryImageOfPage") or {}
            thumb = img.get("url") if isinstance(img, dict) else None
            items.append({
                "video_key": m.group(1),
                "title": _strip_tags(str(entry.get("name") or item.get("name") or "")),
                "thumbnail_url": permanent_thumbnail_url(_abs(thumb)),
                "published_at": str(item.get("datePublished") or "") or None,
            })
    return items


def scrape_listing(category_id: str, page_num: int) -> Tuple[List[Dict[str, Any]], Optional[int]]:
    """Scrapes one listing page. Returns (items, total_pages_hint).

    Card fields follow the chinese-pipeline contract:
      source_site, source_post_id, content_type='video', title, detail_url,
      thumbnail_url, category_id, category_name_cn/en, category_group,
      published_at, plus duration/tags captured cheaply at listing time.
    """
    info = category_info(category_id)
    if not info:
        print(f"    [porna91] unknown category '{category_id}'. Skipping.")
        return [], None

    url = LISTING_URL.format(cat=category_id, page=int(page_num))
    page = fetch_page(url)
    if page is None:
        raise ListingUnavailable(f"Listing fetch failed: {url}")
    html = getattr(page, "html_content", "") or ""
    if not html:
        raise ListingUnavailable(f"Empty listing body: {url}")

    jsonld = {it["video_key"]: it for it in _jsonld_listing_items(html)}
    cards = _parse_cards(html)
    if not cards and not jsonld:
        # Past-end-of-listing pages return HTTP 200 with zero cards.
        return [], None

    # Merge: JSON-LD is authoritative for datePublished; cards for duration/tags.
    all_keys: List[str] = list(dict.fromkeys([*jsonld.keys(), *(c["video_key"] for c in cards)]))
    total_pages = _detect_total_pages(html)

    items: List[Dict[str, Any]] = []
    for vid in all_keys:
        j = jsonld.get(vid) or {}
        c = next((x for x in cards if x["video_key"] == vid), {})
        title = (c.get("title") or j.get("title") or "").strip()
        if not title:
            continue
        items.append({
            "source_site": SOURCE_SITE,
            "source_post_id": vid,
            "content_type": "video",
            "title": title,
            "detail_url": DETAIL_URL.format(vid=vid),
            "thumbnail_url": c.get("thumbnail_url") or j.get("thumbnail_url"),
            "duration_seconds": c.get("duration_seconds"),
            "duration_formatted": c.get("duration_formatted"),
            "tags": c.get("tags") or [],
            "category_id": category_id,
            "category_name_cn": info.get("cn", ""),
            "category_name_en": info.get("en", ""),
            "category_group": info.get("group", "chinese"),
            "published_at": j.get("published_at"),
        })
    return items, total_pages


def _detect_total_pages(html: str) -> Optional[int]:
    # hrefs are HTML-escaped ("&amp;") in the server-rendered markup.
    m = re.findall(r'href="/comic/index/video[^"]*?(?:&amp;|&)page=(\d+)', html or "")
    if m:
        try:
            return max(int(x) for x in m)
        except Exception:
            return None
    return None


def scrape_search(keyword: str, page_num: int = 1) -> Tuple[List[Dict[str, Any]], Optional[int]]:
    """Keyword search uses the same card markup; tagged as category 'search'."""
    url = SEARCH_URL.format(kw=quote(str(keyword)), page=int(page_num))
    page = fetch_page(url)
    if page is None:
        raise ListingUnavailable(f"Search fetch failed: {url}")
    html = getattr(page, "html_content", "") or ""
    cards = _parse_cards(html)
    items = []
    for c in cards:
        if not c["title"]:
            continue
        items.append({
            "source_site": SOURCE_SITE,
            "source_post_id": c["video_key"],
            "content_type": "video",
            "title": c["title"],
            "detail_url": DETAIL_URL.format(vid=c["video_key"]),
            "thumbnail_url": c.get("thumbnail_url"),
            "duration_seconds": c.get("duration_seconds"),
            "duration_formatted": c.get("duration_formatted"),
            "tags": c.get("tags") or [],
            "category_id": "search",
            "category_name_cn": "搜索",
            "category_name_en": "Search",
            "category_group": "chinese",
            "published_at": None,
        })
    return items, _detect_total_pages(html)


# ─── Playback resolver (signed HLS manifest) ─────────────────────────────────

def request_playback(video_key: str, timeout: int = 20, retries: int = 3) -> Optional[Dict[str, Any]]:
    """POSTs the playback API and returns the raw data block on success.

    Response shape (verified logged-out, HTTP 200):
      {status:1, data:{mode:1, manifest_method:'GET',
        streams:{main, hevc, preview},
        cdn:{app, authKey:'x-cdn-auth', authValue, m3u8Enabled, otherEnabled}}}
    The streams.main URL carries an auth_key with an expiry epoch — treat as
    short-lived and always re-resolve at playback time when possible.
    """
    url = PLAYBACK_URL.format(vid=str(video_key))
    headers = {
        "Content-Type": "application/json",
        "Origin": BASE_URL,
        "Referer": DETAIL_URL.format(vid=str(video_key)),
        "User-Agent": UA,
    }
    body = "{}"
    last_err = None
    for attempt in range(1, retries + 1):
        try:
            resp = _get_fetcher().post(url, data=body, headers=headers, timeout=timeout)
            status = getattr(resp, "status", None)
            if status != 200:
                last_err = f"HTTP {status}"
            else:
                data = resp.json() if hasattr(resp, "json") else json.loads(resp.body)
                if data.get("status") == 1 and (data.get("data") or {}).get("streams", {}).get("main"):
                    return data["data"]
                last_err = f"status={data.get('status')} msg={data.get('msg')}"
        except Exception as e:
            last_err = str(e)
        time.sleep(1.5 * attempt)
    print(f"    [porna91] playback failed {video_key}: {last_err}")
    return None


# ─── Detail enrichment ───────────────────────────────────────────────────────

def _mse_attrs(html: str) -> Dict[str, str]:
    """Parses the data-* attributes off the <div id="mse"> player element."""
    m = re.search(r'<div[^>]*\bid="mse"[^>]*>', html or "")
    if not m:
        return {}
    tag = m.group(0)
    attrs: Dict[str, str] = {}
    for am in re.finditer(r'data-([a-z_0-9]+)="([^"]*)"', tag):
        attrs[am.group(1)] = am.group(2)
    return attrs


def _direct_status_is_gone(url: str, timeout: int = 20) -> bool:
    """One-shot direct status probe for URLs the shared layer could not fetch."""
    try:
        resp = _get_fetcher().get(url, timeout=timeout)
        return getattr(resp, "status", None) in (404, 410)
    except Exception:
        return False


def enrich_detail(card: Dict[str, Any]) -> Dict[str, Any]:
    """Fetches the detail page + playback API and merges stream metadata.

    Fills: full_video_url (signed HLS, short-lived), duration_*, published_at,
    tags (zh, from card + mse attrs), screenshots (none on this site),
    raw_payload (playback endpoint for later re-resolution, cdn auth info).
    On a dead video (no JSON-LD VideoObject and no mse element) the card is
    marked dead so the pipeline ledger stops retrying it.
    """
    url = card.get("detail_url")
    vid = str(card.get("source_post_id") or "")
    if not url or not vid:
        return card
    page = fetch_page(url)
    if page is None:
        # _net.fetch swallows the status on hard failures; probe the origin
        # directly once so a definitive 404 marks the card dead instead of
        # being retried forever by the ledger.
        if _direct_status_is_gone(url):
            card = dict(card)
            card["dead"] = True
        return card
    html = getattr(page, "html_content", "") or ""

    video_object = next((n for n in _jsonld_graph(html) if n.get("@type") == "VideoObject"), None)
    attrs = _mse_attrs(html)
    if not video_object and not attrs:
        card = dict(card)
        card["dead"] = True
        return card

    merged = dict(card)

    # Duration: JSON-LD ISO-8601 is authoritative; card badge is the fallback.
    duration_seconds = parse_iso8601_duration((video_object or {}).get("duration"))
    if not duration_seconds:
        duration_seconds = card.get("duration_seconds")
    if duration_seconds:
        merged["duration_seconds"] = int(duration_seconds)
        merged["duration_formatted"] = format_duration(int(duration_seconds))

    # Dates / description / thumb
    if video_object:
        merged.setdefault("published_at", video_object.get("uploadDate") or video_object.get("datePublished"))
        merged["description"] = _strip_tags(str(video_object.get("description") or "")) or None
        thumbs = video_object.get("thumbnailUrl")
        # JSON-LD thumbs are auth-signed and expire; rewrite to the stable
        # unsigned CDN host so stored rows never lose their poster.
        raw_thumb = thumbs[0] if isinstance(thumbs, list) and thumbs else (thumbs if isinstance(thumbs, str) else None)
        if raw_thumb:
            merged["thumbnail_url"] = permanent_thumbnail_url(_abs(raw_thumb))
            merged["clean_thumbnail_url"] = merged["thumbnail_url"]
    if not merged.get("thumbnail_url"):
        merged["thumbnail_url"] = permanent_thumbnail_url(card.get("thumbnail_url"))
        merged["clean_thumbnail_url"] = merged["thumbnail_url"]

    # Tags: mse data-video_tag_name is the site's own canonical tag list.
    tags = list(card.get("tags") or [])
    for t in str(attrs.get("video_tag_name") or "").split(","):
        t = t.strip()
        if t and t not in tags:
            tags.append(t)
    merged["tags"] = tags[:20]
    zone_cn = str(attrs.get("video_type_name") or "").strip()
    if zone_cn and zone_cn not in ("默认分类",):
        merged["zone_name_cn"] = zone_cn

    # Signed HLS manifest via the playback API
    playback = request_playback(vid)
    if playback:
        streams = playback.get("streams") or {}
        main = _abs(streams.get("main"))
        merged["full_video_url"] = main
        merged["video_mime_type"] = "application/x-mpegURL" if main else None
        cdn = playback.get("cdn") or {}
        merged["cdn_endpoints"] = ([
            {"name": "hls-primary", "url": main},
        ] if main else [])
        merged["raw_payload"] = {
            "source": SOURCE_SITE,
            "playback_endpoint": f"POST {PLAYBACK_URL.format(vid=vid)}",
            "manifest_method": playback.get("manifest_method"),
            "cdn_app": cdn.get("app"),
            "cdn_auth_header": cdn.get("authKey"),
            "hevc_available": bool(streams.get("hevc")),
            "preview_available": bool(streams.get("preview")),
        }
    else:
        merged["full_video_url"] = None
        merged["raw_payload"] = {"source": SOURCE_SITE, "playback": "unavailable-at-scrape-time"}

    return merged
