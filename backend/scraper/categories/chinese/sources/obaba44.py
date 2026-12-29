"""obaba44 — reverse-engineered MacCMS source for the obaba network.

Target (user-supplied): https://fk0bjw1n.obaba44.cc — the obaba1.cc portal
issues a random 2-char nonce and redirects to https://{nonce}.obaba{43|44|45}.cc
with an entry path + ?fby query. Reverse-engineering confirmed that every
host in that domain family (the nonce hosts, www.obaba44.cc, obaba44.cc)
serves byte-identical MacCMS content, so this scraper pins the stable
``https://www.obaba44.cc`` base and skips nonce rotation entirely.

Site quirks discovered during RE:

* A bare path without ``/index.html`` (e.g. the site root) returns an ~11KB
  opaque high-entropy binary decoy body. Canonical MacCMS URLs are always
  plain UTF-8 HTML: ``/vodtype/{id}.html`` listings, ``/voddetail/{id}.html``
  details, ``/vodplay/{id}-{sid}-{nid}.html`` play pages. This module uses
  those directly, so no decoy handling is needed.
* Listing pages show 24 items in ``<div class="tmb">`` blocks; pagination is
  ``/vodtype/{id}-{page}.html`` and every page link is visible in the pager.
* ``tmb-duration`` badges are NOT durations — they are view counters with a
  heart icon, so no duration is taken from listings.
* Play pages embed ``var player_aaaa={...}`` (a JSON object, terminated by
  ``}</script>``, no semicolon) whose ``url`` field is a directly playable
  HLS manifest (verified: HTTP 200, #EXTM3U VOD playlist). Multi-part videos
  chain through ``link_next`` (e.g. /vodplay/{id}-1-2.html); this module
  follows that chain to collect every part's manifest.
* Some manifests list ``.jpg`` segments with EXT-X-DISCONTINUITY markers
  (image-sequence encoding). Per instructions NOTHING is filtered: the
  manifest URL is recorded regardless of what the segments look like, and
  when ffprobe cannot read the stream the row keeps a generic 'HD' label.

Card fields follow the chinese-pipeline contract:
  source_site, source_post_id, content_type='video', title, detail_url,
  thumbnail_url, category_id, category_name_cn/en, category_group,
  published_at (filled from the detail page during enrichment).
"""

from __future__ import annotations

import html as _html
import json
import re
import shutil
import subprocess
import sys as _sys
import urllib.error
import urllib.request
from pathlib import Path as _Path
from typing import Any, Dict, List, Optional, Tuple

# Vendored scrapling fallback (same pattern as the other chinese sources):
# prefer the real scrapling install; fall back to the vendored copy under
# backend/scraper/scrapling so CI and local runs both resolve it.
try:
    from scrapling import Fetcher  # type: ignore
except Exception:  # pragma: no cover
    _vendored = _Path(__file__).resolve().parents[3]  # .../backend/scraper
    if str(_vendored) not in _sys.path:
        _sys.path.insert(0, str(_vendored))
    try:
        from scrapling import Fetcher  # type: ignore
    except Exception:
        Fetcher = None

from scraper.categories.listing_errors import ListingUnavailable
from scraper import net as _net

BASE_URL = "https://www.obaba44.cc"
SOURCE_SITE = "obaba44"
_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"

# Canonical MacCMS URL shapes.
LISTING_URL = BASE_URL + "/vodtype/{cat}.html"
LISTING_URL_PAGED = BASE_URL + "/vodtype/{cat}-{page}.html"
DETAIL_URL = BASE_URL + "/voddetail/{vid}.html"
PLAY_URL = BASE_URL + "/vodplay/{vid}-1-1.html"

# Every live category observed on the site (32). The obaba nav reuses some
# labels across ids (e.g. 20/86 and 74/80) — ids are kept verbatim so the
# crawl covers the whole catalogue; nothing is filtered.
CATEGORIES: Dict[str, Dict[str, str]] = {
    "12": {"cn": "国产色情", "en": "Domestic色情", "group": "chinese"},
    "20": {"cn": "日本无码", "en": "Japan Uncensored", "group": "chinese"},
    "21": {"cn": "自拍偷拍", "en": "Selfie & Candid", "group": "chinese"},
    "22": {"cn": "人妻熟女", "en": "Married & Mature", "group": "chinese"},
    "23": {"cn": "黑人洋屌", "en": "Black Male", "group": "chinese"},
    "24": {"cn": "欧美精品", "en": "Western Premium", "group": "chinese"},
    "25": {"cn": "岛国女优", "en": "Island Actresses", "group": "chinese"},
    "26": {"cn": "萝莉少女", "en": "Loli & Teens", "group": "chinese"},
    "55": {"cn": "国产精品", "en": "Chinese Premium", "group": "chinese"},
    "56": {"cn": "国产直播", "en": "Chinese Livestream", "group": "chinese"},
    "57": {"cn": "动漫禁漫", "en": "Anime & H-Manga", "group": "chinese"},
    "58": {"cn": "黑料吃瓜", "en": "Scandal & Gossip", "group": "chinese"},
    "60": {"cn": "欧美大屌", "en": "Western Big Dick", "group": "chinese"},
    "61": {"cn": "探花约炮", "en": "Tan Hua Hookups", "group": "chinese"},
    "63": {"cn": "华语精品", "en": "Chinese-Speaking Premium", "group": "chinese"},
    "64": {"cn": "乱伦精品", "en": "Incest Premium", "group": "chinese"},
    "65": {"cn": "学生合集", "en": "Student Collection", "group": "chinese"},
    "69": {"cn": "卡通动漫", "en": "Cartoon Anime", "group": "chinese"},
    "70": {"cn": "乱伦中出", "en": "Incest Creampie", "group": "chinese"},
    "71": {"cn": "传媒原创", "en": "Media Original", "group": "chinese"},
    "72": {"cn": "口爆颜射", "en": "Facial & Creampie", "group": "chinese"},
    "74": {"cn": "日本有码", "en": "Japan Censored", "group": "chinese"},
    "75": {"cn": "中文字幕", "en": "Chinese Subtitles", "group": "chinese"},
    "76": {"cn": "吃瓜爆料", "en": "Gossip Leaks", "group": "chinese"},
    "77": {"cn": "角色扮演", "en": "Role Play", "group": "chinese"},
    "78": {"cn": "淫娃自慰", "en": "Masturbation", "group": "chinese"},
    "80": {"cn": "日本有码", "en": "Japan Censored (alt)", "group": "chinese"},
    "81": {"cn": "主播网红", "en": "Streamers & Influencers", "group": "chinese"},
    "84": {"cn": "韩国直播", "en": "Korean Livestream", "group": "chinese"},
    "86": {"cn": "日本无码", "en": "Japan Uncensored (alt)", "group": "chinese"},
    "88": {"cn": "重口调教", "en": "Hardcore Training", "group": "chinese"},
    "89": {"cn": "户外打野", "en": "Outdoor Hunting", "group": "chinese"},
}

DEFAULT_CATEGORIES: List[str] = list(CATEGORIES.keys())


def category_info(category_id: str) -> Optional[Dict[str, Any]]:
    info = CATEGORIES.get(str(category_id))
    if not info:
        return None
    return {
        "cn": info["cn"],
        "en": info["en"],
        "group": info.get("group", "chinese"),
        "content_type": "video",
    }


def fetch_page(url: str, timeout: int = 30, retries: int = 3) -> Optional[Any]:
    page = _net.fetch(url, timeout=timeout, retries=retries)
    fetch_page.last_status = page.status if page is not None else None
    if page is not None and page.status == 200 and not page.challenge and not page.error:
        return page
    return None


def _abs(url: Optional[str]) -> Optional[str]:
    url = (url or "").strip()
    if not url:
        return None
    if url.startswith("//"):
        return "https:" + url
    if url.startswith("/"):
        return BASE_URL + url
    return url


def _unescape(text: Optional[str]) -> str:
    if not text:
        return ""
    text = _html.unescape(text)
    text = re.sub(r"<[^>]+>", " ", text)
    text = re.sub(r"\s+", " ", text).strip()
    return text


def _direct_status_is_gone(url: str, timeout: int = 20) -> bool:
    """Definitive 404 probe used to mark dead cards instead of retrying forever."""
    try:
        req = urllib.request.Request(url, headers={"User-Agent": _UA})
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status == 404
    except urllib.error.HTTPError as e:
        return e.code == 404
    except Exception:
        return False


# Card terminator varies by template generation: older pages close with
# <div class="tmb-actions">, newer ones with <div class="tmb-data">. Both
# follow the card's href/img/description markup, so either works as a stop;
# the lookahead also lets the final block match to end-of-page.
_RE_TMB = re.compile(
    r'<div class="tmb">(.*?)(?=<div class="tmb">|<div class="tmb-actions">|<div class="tmb-data">)',
    re.S,
)
_RE_DETAIL_HREF = re.compile(r'href="(/voddetail/(\d+)\.html)"')
_RE_DATA_SRC = re.compile(r'data-src="([^"]+)"')
_RE_DESC = re.compile(r'<div class="tmb-description">(.*?)</div>', re.S)
_RE_ALT = re.compile(r'alt="([^"]*)"')
_RE_PAGE_LINK = re.compile(r'/vodtype/(\d+)-(\d+)\.html')


def _parse_cards(html: str) -> List[Dict[str, Any]]:
    """Parses <div class="tmb"> listing cards (detail id, title, thumbnail)."""
    cards: List[Dict[str, Any]] = []
    for block in _RE_TMB.findall(html or ""):
        mh = _RE_DETAIL_HREF.search(block)
        if not mh:
            continue
        vid = mh.group(2)
        title = None
        md = _RE_DESC.search(block)
        if md:
            title = _unescape(md.group(1))
        if not title:
            ma = _RE_ALT.search(block)
            if ma:
                title = _unescape(ma.group(1))
        thumb = None
        mt = _RE_DATA_SRC.search(block)
        if mt:
            thumb = _abs(mt.group(1))
        cards.append({"vid": vid, "title": title or "", "thumbnail_url": thumb})
    return cards


def _detect_total_pages(html: str, category_id: str) -> Optional[int]:
    pages = [int(n) for cid, n in _RE_PAGE_LINK.findall(html or "") if cid == str(category_id)]
    return max(pages) if pages else None


def scrape_listing(category_id: str, page_num: int) -> Tuple[List[Dict[str, Any]], Optional[int]]:
    """Scrapes one /vodtype listing page. Returns (items, total_pages_hint).

    A real 200 page with zero cards signals the true end of the catalogue;
    the pipeline pins the cursor there (same contract as the other sources).
    """
    info = category_info(category_id)
    if not info:
        print(f"    [obaba44] unknown category '{category_id}'. Skipping.")
        return [], None

    if int(page_num) <= 1:
        url = LISTING_URL.format(cat=category_id)
    else:
        url = LISTING_URL_PAGED.format(cat=category_id, page=int(page_num))
    page = fetch_page(url)
    if page is None:
        raise ListingUnavailable(f"Listing fetch failed: {url}")
    html = getattr(page, "html_content", "") or ""
    if not html:
        raise ListingUnavailable(f"Empty listing body: {url}")

    cards = _parse_cards(html)
    total_pages = _detect_total_pages(html, category_id)
    if not cards:
        return [], total_pages

    items: List[Dict[str, Any]] = []
    for c in cards:
        vid = c["vid"]
        title = c["title"].strip()
        if not title:
            continue
        items.append({
            "source_site": SOURCE_SITE,
            "source_post_id": vid,
            "content_type": "video",
            "title": title,
            "detail_url": DETAIL_URL.format(vid=vid),
            "thumbnail_url": c["thumbnail_url"],
            "tags": [],
            "category_id": str(category_id),
            "category_name_cn": info.get("cn", ""),
            "category_name_en": info.get("en", ""),
            "category_group": info.get("group", "chinese"),
            "published_at": None,  # filled from the detail page in enrich_detail
        })
    return items, total_pages


def _probe_hls_resolution(hls_url: str, timeout: int = 25) -> Optional[Tuple[int, int]]:
    """Probes the rendition resolution of the HLS manifest with ffprobe.

    Some obaba manifests are image-sequence streams (.jpg segments with
    EXT-X-DISCONTINUITY) that ffprobe may not read; when that happens the
    caller keeps the generic 'HD' fallback label. Nothing is filtered on a
    failed probe — the manifest is recorded regardless.
    """
    if not hls_url:
        return None
    if not shutil.which("ffprobe"):
        return None
    for attempt in (1, 2):
        try:
            proc = subprocess.run(
                [
                    "ffprobe", "-v", "error",
                    "-user_agent", _UA,
                    "-select_streams", "v:0",
                    "-show_entries", "stream=width,height",
                    "-of", "csv=p=0",
                    "-analyzeduration", "1500000", "-probesize", "1500000",
                    hls_url,
                ],
                capture_output=True, text=True, timeout=timeout,
            )
            line = (proc.stdout or "").strip().splitlines()[0] if proc.stdout else ""
            parts = [p.strip() for p in line.split(",")]
            if len(parts) >= 2 and parts[0].isdigit() and parts[1].isdigit():
                return int(parts[0]), int(parts[1])
        except Exception as e:
            if attempt == 2:
                print(f"    [obaba44] ffprobe failed twice for {hls_url[:80]}: {e}")
    return None


_RE_PLAYER = re.compile(r'var\s+player_aaaa\s*=\s*(\{.+?\})\s*(?:;|</script>)', re.S)
_RE_DETAIL_DATE = re.compile(r"(19|20)(\d\d)-(\d\d)-(\d\d)")
_RE_H1 = re.compile(r"<h1[^>]*>(.*?)</h1>", re.S)


def _fetch_player_chain(vid: str, max_parts: int = 40) -> List[Dict[str, Any]]:
    """Follows the /vodplay link_next chain and returns every part's player JSON."""
    parts: List[Dict[str, Any]] = []
    next_path = f"/vodplay/{vid}-1-1.html"
    seen: set = set()
    while next_path and next_path not in seen and len(parts) < max_parts:
        seen.add(next_path)
        url = _abs(next_path)
        page = fetch_page(url, timeout=25, retries=2)
        if page is None:
            break
        html = getattr(page, "html_content", "") or ""
        m = _RE_PLAYER.search(html)
        if not m:
            break
        try:
            data = json.loads(m.group(1))
        except Exception:
            break
        parts.append(data)
        nxt = str(data.get("link_next") or "").strip()
        next_path = nxt if nxt.startswith("/") else ""
    return parts


_RE_DEAD_HOST = re.compile(
    r"^https?://(?:[^/]*\.)?(?:gakk[a-z0-9-]*\.top|xibaom\d+\.(?:com|top)|xibaocj\.com)(?:/|$)",
    re.I,
)
_DEAD_HOST_CACHE: set[str] = set()


def _is_playable_m3u8(url: str, timeout: int = 6) -> bool:
    """Fast pre-check so unreachable/broken HLS hosts are skipped at scrape time."""
    if not url or _RE_DEAD_HOST.match(url):
        return False
    m = re.match(r"^https?://([^/?#]+)", url, re.I)
    host = m.group(1).lower() if m else ""
    if host and host in _DEAD_HOST_CACHE:
        return False
    try:
        import urllib.request
        req = urllib.request.Request(
            url,
            headers={"User-Agent": "Mozilla/5.0", "Referer": "https://www.obaba44.cc/"},
        )
        with urllib.request.urlopen(req, timeout=timeout) as r:
            if r.status != 200:
                return False
            head = r.read(256).decode("utf-8", "ignore")
            return "#EXTM3U" in head
    except Exception as e:
        code = getattr(e, "code", None)
        if host and code in (520, 521, 522, 523, 524, 525, 526, 530):
            _DEAD_HOST_CACHE.add(host)
        return False


def enrich_detail(card: Dict[str, Any]) -> Dict[str, Any]:
    """Fetches the detail page (date/title) and the play chain (HLS manifests).

    Fills: published_at, full_video_url (first part's manifest), all part
    manifests in raw_payload, video_mime_type, resolution/quality via ffprobe.
    On a definitive 404 or unreachable/dead HLS host, the card is marked dead
    so the ledger stops retrying and skips storing unplayable videos.
    """
    url = card.get("detail_url")
    vid = str(card.get("source_post_id") or "")
    if not url or not vid:
        return card
    page = fetch_page(url)
    if page is None:
        if _direct_status_is_gone(url):
            card = dict(card)
            card["dead"] = True
        return card
    html = getattr(page, "html_content", "") or ""

    merged = dict(card)

    # Detail page: first date in the document is this video's own date
    # (related-video tiles carry older dates further down).
    if not merged.get("published_at"):
        dm = _RE_DETAIL_DATE.search(html)
        if dm:
            merged["published_at"] = f"{dm.group(1)}{dm.group(2)}-{dm.group(3)}-{dm.group(4)}"
    hm = _RE_H1.search(html)
    if hm:
        h1_title = _unescape(hm.group(1))
        if h1_title and not merged.get("title"):
            merged["title"] = h1_title

    # Play chain: keep only directly playable HLS manifests (skip dead hosts).
    parts = _fetch_player_chain(vid)
    first_url = None
    all_urls: List[str] = []
    skipped_unplayable = 0
    for part in parts:
        u = _abs(str(part.get("url") or ""))
        if not u:
            continue
        if not _is_playable_m3u8(u):
            skipped_unplayable += 1
            continue
        all_urls.append(u)
        if first_url is None:
            first_url = u
    if first_url:
        merged["full_video_url"] = first_url
        merged["video_mime_type"] = "application/x-mpegURL"
        merged["cdn_endpoints"] = [{"name": f"hls-part-{i + 1}", "url": u} for i, u in enumerate(all_urls)]
        merged["raw_payload"] = {
            "source": SOURCE_SITE,
            "play_url": PLAY_URL.format(vid=vid),
            "parts": len(all_urls),
            "part_urls": all_urls,
        }
        probed = _probe_hls_resolution(first_url)
        if probed:
            w, h = probed
            merged["resolution"] = f"{w}x{h}"
            merged["quality_label"] = f"{min(w, h)}p"
            merged["quality_score"] = min(w, h)
        else:
            merged["resolution"] = None
            merged["quality_label"] = "HD"
            merged["quality_score"] = 720
    else:
        merged["full_video_url"] = None
        if skipped_unplayable > 0:
            merged["dead"] = True
            merged["raw_payload"] = {"source": SOURCE_SITE, "playback": "unplayable-host-skipped"}
        else:
            merged["raw_payload"] = {"source": SOURCE_SITE, "playback": "unavailable-at-scrape-time"}
    return merged