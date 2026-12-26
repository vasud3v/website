"""Dead-video verifier for Voyeur House AVS sources.

Many legacy HotScopes / RealLifeCam rows point at ``rlct.php`` (an ad decoy)
while their ``detail_url`` embeds a ``clicknplay.to`` iframe whose file has
been deleted upstream (``"Can't create video code"``).

What it does
------------
1. Fetches active rows per site via the existing read RPCs
   (``scraper_get_<site>_videos``).
2. Walks ``detail_url`` -> ``hotscopes.*/embed/...`` -> ``clicknplay.to/...``
   (skipping ad decoys like ``rlct.php``).
3. Classifies each video strictly:
   - ``alive``: found a playable stream URL or packed player script.
   - ``dead``: definitive upstream removal (404/410, ``"Can't create video code"``,
     ``"File was deleted"``, or no non-ad embed iframe on a readable detail page).
   - ``unknown``: transport error, timeout, or 5xx (NEVER marked dead).
4. In ``--apply`` mode, soft-deletes dead rows (``status='dead'``) via the
   service-role REST endpoint on ``scraper.<site>_videos``.

Usage:
    python -X utf8 scraper/categories/voyeurhouse/verify_dead.py --limit 50
    python -X utf8 scraper/categories/voyeurhouse/verify_dead.py --sites hotscopesvoyeurhouse --limit 200 --apply
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

_REPO_ROOT = Path(__file__).resolve().parents[3]
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

DEFAULT_SITES = ("hotscopesvoyeurhouse", "hotscopesspygasm", "hotscopesreallifecam")
DEFAULT_LIMIT = 50
DEFAULT_WORKERS = 6

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
)

DEAD_BODY_RE = re.compile(
    r"can'?t create video code|file was deleted|file not found|video (?:has been )?(?:removed|deleted|not found)",
    re.I,
)
AD_IFRAME_RE = re.compile(r"rlct\.php|a-ads\.com|doubleclick\.net|googlesyndication", re.I)
IFRAME_SRC_RE = re.compile(r'<iframe\b[^>]*\bsrc=["\']([^"\']+)["\']', re.I)
MEDIA_URL_RE = re.compile(r'https?://[^\s"\'<>]+?\.(?:mp4|m3u8|webm)(?:\?[^\s"\'<>]*)?', re.I)
PACKED_RE = re.compile(r"eval\(function\(p,a,c,k,e,d\)", re.I)


def _load_env() -> Dict[str, str]:
    env = dict(os.environ)
    for candidate in (_REPO_ROOT.parent / ".env", _REPO_ROOT / ".env"):
        if not candidate.exists():
            continue
        for line in candidate.read_text(encoding="utf-8", errors="ignore").splitlines():
            if "=" in line and not line.strip().startswith("#"):
                k, v = line.split("=", 1)
                env.setdefault(k.strip(), v.strip().strip('"').strip("'"))
    return env


def _http_get(url: str, referer: str = "https://hotscopes.net/", timeout: int = 15) -> Tuple[int, str]:
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": UA,
            "Referer": referer,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return int(resp.status), resp.read().decode("utf-8", errors="ignore")
    except urllib.error.HTTPError as exc:
        return int(exc.code), ""
    except Exception:
        return 0, ""


def _extract_non_ad_iframes(html: str) -> List[str]:
    out: List[str] = []
    for src in IFRAME_SRC_RE.findall(html or ""):
        if AD_IFRAME_RE.search(src):
            continue
        if src.startswith("//"):
            src = "https:" + src
        if src.startswith("http") and src not in out:
            out.append(src)
    return out


def fetch_rows(env: Dict[str, str], site: str, limit: int, offset: int, sort: str) -> List[Dict[str, Any]]:
    supa_url = env.get("SUPABASE_URL", "https://supabase.chuglii.in").rstrip("/")
    key = env.get("SUPABASE_ANON_KEY", "")
    req = urllib.request.Request(
        f"{supa_url}/rest/v1/rpc/scraper_get_{site}_videos",
        data=json.dumps({
            "p_source_site": site,
            "p_tag": None,
            "p_category": None,
            "p_search": None,
            "p_sort": sort,
            "p_limit": int(limit),
            "p_offset": int(offset),
        }).encode(),
        headers={
            "apikey": key,
            "Authorization": f"Bearer {key}",
            "Content-Type": "application/json",
            "User-Agent": UA,
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        data = json.loads(resp.read().decode("utf-8", errors="ignore"))
        return data if isinstance(data, list) else []


def probe_row(row: Dict[str, Any]) -> Tuple[str, str, str]:
    """Return ``(id, verdict, detail)`` where verdict is alive|dead|unknown."""
    vid = str(row.get("id") or "")
    detail_url = str(row.get("detail_url") or "").strip()
    if not detail_url.startswith("http"):
        return vid, "unknown", "missing detail_url"

    status, html = _http_get(detail_url, referer="https://hotscopes.net/")
    if status in (404, 410):
        return vid, "dead", f"detail HTTP {status}"
    if status != 200 or not html:
        return vid, "unknown", f"detail HTTP {status}"

    if DEAD_BODY_RE.search(html):
        return vid, "dead", "detail page dead marker"

    # Follow up to 2 levels: detail -> hotscopes/embed -> clicknplay
    queue: List[Tuple[str, str]] = [(u, detail_url) for u in _extract_non_ad_iframes(html)]
    if not queue:
        if MEDIA_URL_RE.search(html) or PACKED_RE.search(html):
            return vid, "alive", "stream directly on detail page"
        return vid, "dead", "no non-ad iframe or stream on detail page"

    seen: set[str] = set()
    steps = 0
    saw_transport_error = False
    while queue and steps < 6:
        cur_url, ref = queue.pop(0)
        if cur_url in seen:
            continue
        seen.add(cur_url)
        steps += 1

        c_status, c_html = _http_get(cur_url, referer=ref)
        if c_status in (404, 410):
            continue
        if c_status == 0 or c_status >= 500:
            saw_transport_error = True
            continue
        if DEAD_BODY_RE.search(c_html):
            return vid, "dead", f"{cur_url[:60]} -> dead marker"
        if MEDIA_URL_RE.search(c_html) or PACKED_RE.search(c_html):
            return vid, "alive", f"stream/packer at {cur_url[:60]}"
        for nxt in _extract_non_ad_iframes(c_html):
            if nxt not in seen:
                queue.append((nxt, cur_url))

    if saw_transport_error:
        return vid, "unknown", "upstream timeout/5xx while probing embeds"
    return vid, "dead", "no live stream in embed chain"


def mark_dead(env: Dict[str, str], site: str, dead_ids: List[str]) -> Tuple[bool, str]:
    if not dead_ids:
        return True, "nothing to mark"
    service_key = env.get("SUPABASE_SERVICE_ROLE_KEY") or env.get("SUPABASE_SERVICE_KEY") or ""
    if not service_key:
        return False, "SUPABASE_SERVICE_ROLE_KEY not set (cannot apply updates)"
    supa_url = env.get("SUPABASE_URL", "https://supabase.chuglii.in").rstrip("/")
    table = f"{site}_videos"
    id_list = ",".join(dead_ids)
    req = urllib.request.Request(
        f"{supa_url}/rest/v1/{table}?id=in.({id_list})",
        data=json.dumps({"status": "dead"}).encode(),
        headers={
            "apikey": service_key,
            "Authorization": f"Bearer {service_key}",
            "Accept-Profile": "scraper",
            "Content-Profile": "scraper",
            "Content-Type": "application/json",
            "Prefer": "return=minimal",
            "User-Agent": UA,
        },
        method="PATCH",
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            return resp.status in (200, 204), f"HTTP {resp.status}"
    except urllib.error.HTTPError as exc:
        return False, f"HTTP {exc.code}: {exc.read().decode('utf-8', 'ignore')[:200]}"
    except Exception as exc:
        return False, str(exc)


def verify_site(
    env: Dict[str, str],
    site: str,
    *,
    limit: int,
    offset: int,
    sort: str,
    workers: int,
    apply_changes: bool,
) -> Dict[str, Any]:
    rows = fetch_rows(env, site, limit, offset, sort)
    if not rows:
        print(f"  [{site}] no rows returned.")
        return {"site": site, "checked": 0, "alive": 0, "dead": 0, "unknown": 0}

    alive_ids: List[str] = []
    dead_ids: List[str] = []
    unknown_ids: List[str] = []
    with ThreadPoolExecutor(max_workers=max(1, workers)) as pool:
        for vid, verdict, detail in pool.map(probe_row, rows):
            if verdict == "alive":
                alive_ids.append(vid)
            elif verdict == "dead":
                dead_ids.append(vid)
                print(f"      [{site}] DEAD {vid} ({detail})")
            else:
                unknown_ids.append(vid)

    if apply_changes and dead_ids:
        ok, msg = mark_dead(env, site, dead_ids)
        print(f"  [{site}] apply dead={len(dead_ids)} -> ok={ok} ({msg})")
    print(
        f"  [{site}] checked={len(rows)} alive={len(alive_ids)} "
        f"dead={len(dead_ids)} unknown={len(unknown_ids)}"
    )
    return {
        "site": site,
        "checked": len(rows),
        "alive": len(alive_ids),
        "dead": len(dead_ids),
        "unknown": len(unknown_ids),
        "dead_ids": dead_ids,
    }


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Verify Voyeur House AVS stream liveness")
    parser.add_argument("--sites", default=",".join(DEFAULT_SITES), help="comma-separated site list")
    parser.add_argument("--limit", type=int, default=DEFAULT_LIMIT, help="rows per site")
    parser.add_argument("--offset", type=int, default=0)
    parser.add_argument("--sort", default="oldest", choices=["newest", "oldest"])
    parser.add_argument("--workers", type=int, default=DEFAULT_WORKERS)
    parser.add_argument("--apply", action="store_true", help="soft-delete dead rows (status='dead')")
    args = parser.parse_args(argv)

    env = _load_env()
    sites = [s.strip() for s in args.sites.split(",") if s.strip()]
    started = time.time()
    summaries = []
    for site in sites:
        try:
            summaries.append(
                verify_site(
                    env,
                    site,
                    limit=args.limit,
                    offset=args.offset,
                    sort=args.sort,
                    workers=args.workers,
                    apply_changes=args.apply,
                )
            )
        except Exception as exc:
            print(f"  [!] {site} failed: {exc}")

    print(
        f"\n[voyeurhouse verify_dead] sites={len(summaries)} "
        f"checked={sum(s['checked'] for s in summaries)} "
        f"dead={sum(s['dead'] for s in summaries)} "
        f"elapsed={time.time() - started:.1f}s"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
