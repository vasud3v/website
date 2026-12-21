"""Upstream site client: live-tab scraping and video-page stream resolution.

Everything the site exposes is server-rendered:
  - live tab: 20 `a.realtime-card` items; the full title lives in `aria-label`,
    the cover in an obfuscated lazy-load attribute (`data-*` -> pic.biacea.cn).
  - video page: the whole DPlayer config is embedded inline in
    `div.dplayer[data-config='{JSON}']`; `video.url` is the signed HLS
    manifest (auth_key token, enforced upstream - 400 without it).

Fetching goes through scrapling's chrome-impersonated Fetcher, which is what
the upstream tolerates consistently.
"""

from __future__ import annotations

import json
import re
import time
from dataclasses import dataclass, field
from typing import Optional
from urllib.parse import urljoin

from scrapling.fetchers import Fetcher

from config import BASE_URL, LIVE_TAB_PATH, REQUEST_TIMEOUT, REFERER, UPSTREAM_RETRIES, USER_AGENT, VIDEO_PAGE_PATH


@dataclass
class LiveStream:
    id: str
    title: str
    thumbnail_url: str
    page_url: str

    def __str__(self) -> str:  # pragma: no cover - display helper
        return f"[{self.id}] {self.title}"


@dataclass
class ResolvedStream:
    id: str
    m3u8_url: str
    poster_url: Optional[str] = None
    live: bool = False
    video_status: Optional[str] = None
    page_url: str = ""


@dataclass
class ScrapeStats:
    requests: int = 0
    retries: int = 0
    token_refreshes: int = 0
    errors: list = field(default_factory=list)


class UpstreamError(RuntimeError):
    """Raised when the upstream site fails us in a way worth surfacing."""


class LiveStreamScraper:
    """Scrapes the 实时监控 live feed and resolves signed HLS manifests."""

    def __init__(self, base_url: str = BASE_URL):
        self.base = base_url.rstrip("/")
        self.stats = ScrapeStats()

    # ── low-level fetch ──────────────────────────────────────────────

    def _get(self, url: str, *, expect_html: bool = True) -> str:
        """GET with retries. Returns decoded text."""
        last_exc: Exception | None = None
        for attempt in range(1, UPSTREAM_RETRIES + 1):
            self.stats.requests += 1
            try:
                r = Fetcher.get(
                    url,
                    timeout=REQUEST_TIMEOUT,
                    impersonate="chrome",
                    headers={"Referer": REFERER},
                )
                if r.status == 200:
                    return r.body.decode("utf-8", "replace")
                # 4xx from the site itself is usually a soft block or a dead
                # token - retrying immediately rarely helps, but one backoff
                # round is cheap.
                last_exc = UpstreamError(f"HTTP {r.status} for {url}")
            except Exception as exc:  # scrapling/network errors
                last_exc = exc
            self.stats.retries += 1
            time.sleep(min(2 ** attempt, 8))
        raise UpstreamError(f"failed after {UPSTREAM_RETRIES} attempts: {url} ({last_exc})")

    # ── live tab ─────────────────────────────────────────────────────

    def list_live(self) -> list[LiveStream]:
        """Scrape the /category/sstp/live/ tab -> 20 card entries."""
        html = self._get(self.base + LIVE_TAB_PATH)
        return self.parse_live_tab(html)

    @staticmethod
    def parse_live_tab(html: str) -> list[LiveStream]:
        items: list[LiveStream] = []
        seen: set[str] = set()
        card_re = re.compile(
            r'<a class="realtime-card" href="([^"]+)" aria-label="([^"]*)">(.*?)</a>',
            re.S,
        )
        for href, label, inner in card_re.findall(html):
            id_match = re.search(r"/video/(\d+)/", href)
            if not id_match:
                continue
            vid = id_match.group(1)
            if vid in seen:
                continue
            seen.add(vid)
            # Cover sits in an obfuscated lazy-load attr; match any data-* attr
            # holding an image URL instead of hardcoding the (rotating) name.
            thumb = ""
            m = re.search(r'data-[a-z]+="(https?://[^"]+\.(?:jpe?g|png|webp))"', inner, re.I)
            if m:
                thumb = m.group(1)
            items.append(
                LiveStream(
                    id=vid,
                    title=label.strip(),
                    thumbnail_url=thumb,
                    page_url=urljoin(BASE_URL, href),
                )
            )
        return items

    # ── video page resolution ────────────────────────────────────────

    def resolve(self, video_id: str) -> ResolvedStream:
        """Fetch a video page and extract the inline player config."""
        page_url = self.base + VIDEO_PAGE_PATH.format(id=video_id)
        html = self._get(page_url)
        resolved = self.parse_video_page(html, video_id)
        if resolved is None:
            raise UpstreamError(f"no player config found on {page_url}")
        resolved.page_url = page_url
        return resolved

    @staticmethod
    def parse_video_page(html: str, video_id: str) -> Optional[ResolvedStream]:
        cfg_match = re.search(r"data-config='([^']+)'", html)
        if not cfg_match:
            return None
        try:
            cfg = json.loads(cfg_match.group(1))
        except json.JSONDecodeError:
            return None
        video = cfg.get("video") or {}
        url = video.get("url") or ""
        if not url.startswith(("http://", "https://")):
            return None
        status = re.search(r'data-video_status="([^"]*)"', html)
        return ResolvedStream(
            id=video_id,
            m3u8_url=url,
            poster_url=video.get("pic") or None,
            live=cfg.get("live") is True,
            video_status=status.group(1) if status else None,
        )


def sanitize_filename(name: str, max_len: int = 120) -> str:
    """Make a title safe to use as a filename on Windows."""
    name = re.sub(r"[\\/:*?\"<>|\r\n\t]+", " ", name).strip()
    name = re.sub(r"\s+", " ", name)
    return name[:max_len].strip(" .") or "untitled"


# ── Cover-image decryption ────────────────────────────────────────────────
# Cover images on pic.biacea.cn are AES-128-CBC encrypted at rest; the site
# decrypts client-side (image.0821.js Web Worker, CryptoJS). Verified: raw
# bytes -> decrypt -> valid JPEG. Key/IV embedded as charcode strings there.

IMAGE_KEY = b"f5d965df75336270"
IMAGE_IV = b"97b60394abc2fbe1"


def decrypt_image(data: bytes) -> bytes:
    """Decrypt an upstream cover image (AES-128-CBC/PKCS7) to plain JPEG."""
    import urllib.request

    from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
    from cryptography.hazmat.primitives.padding import PKCS7

    dec = Cipher(algorithms.AES(IMAGE_KEY), modes.CBC(IMAGE_IV)).decryptor()
    padded = dec.update(data) + dec.finalize()
    u = PKCS7(128).unpadder()
    return u.update(padded) + u.finalize()


def fetch_thumb(image_url: str) -> bytes:
    """Fetch + decrypt a cover image; returns plain JPEG bytes."""
    import urllib.request

    req = urllib.request.Request(image_url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT) as resp:
        return decrypt_image(resp.read())
