"""Shared configuration for the 91吃瓜网 live-stream scraper."""

from __future__ import annotations

import os

# ── Upstream site ────────────────────────────────────────────────────────
# The brand canonicalizes to www.91cg1.com but serves from rotating mirrors
# (h4gaz3.jpzydpzm.cc, box.jpzydpzm.cc, ...). Any mirror works for scraping;
# override with CHUGLII_BASE env or --base.
BASE_URL = os.environ.get("CHUGLII_BASE", "https://h4gaz3.jpzydpzm.cc")

LIVE_TAB_PATH = "/category/sstp/live/"
VIDEO_PAGE_PATH = "/category/sstp/video/{id}/"

# ── HTTP ─────────────────────────────────────────────────────────────────
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
)
REFERER = "https://www.google.com/"
REQUEST_TIMEOUT = 20          # seconds, per HTTP request
UPSTREAM_RETRIES = 3          # retries per fetch (token refresh is separate)

# ── Downloader ───────────────────────────────────────────────────────────
DEFAULT_WORKERS = 6           # concurrent segment downloads
SEGMENT_RETRIES = 4
RETRY_BACKOFF = 1.5           # seconds, exponential base
TOKEN_REFRESH_ATTEMPTS = 3    # re-resolve page + playlist on 4xx
POLITE_DELAY = 0.0            # optional gap between segment requests (seconds)

# ── Output ───────────────────────────────────────────────────────────────
DEFAULT_OUT_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "downloads")
FFMPEG = os.environ.get("FFMPEG", "ffmpeg")
