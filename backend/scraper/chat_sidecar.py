#!/usr/bin/env python3
"""Automatic multi-room live chat/tip/emoji/hype engagement sidecar for cb.xxx.

Runs either for a single room (`--username`) or automatically across multiple
live rooms (`--auto`) inside ONE shared headless Chromium browser (blocking
video/image/font/css requests so each tab stays lightweight).

Aggregates observed `.msg-text` DOM events into compact 10-second buckets
(matching `database.EngagementBucket`) and merges them into Supabase
`public.recording_engagement`. Zero raw chat text is ever stored or logged.

Requirements (optional — not needed by Go recorders):
    pip install playwright
    playwright install chromium

Usage:
    # Single room
    python backend/scraper/chat_sidecar.py --username <room> --filename <rec.mp4> --duration 300

    # Automatic multi-room (shared browser, watches up to 8 live rooms at once)
    python backend/scraper/chat_sidecar.py --auto --max-tabs 8 --duration 0

Note: If any page displays a Cloudflare/CAPTCHA challenge, that tab stops
immediately and exits cleanly without attempting to bypass it.
"""

from __future__ import annotations

import argparse
import json
import os
import pathlib
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

HYPE_RE = re.compile(
    r"\b(?:omg+|wow+|hot+|sexy|damn+|yes+|yess+|lol+|lmao+|fire|insane|amazing|beautiful|gorgeous|queen|perfect|cum+|oh+)\b",
    re.I,
)
TIP_RE = re.compile(r"^(?:([a-zA-Z0-9_]{2,32})\s+)?tipped\s+(\d{1,6})\s+tokens?\b", re.I)
TIP_ANY_RE = re.compile(r"\btipped\s+(\d{1,6})\s+tokens?\b", re.I)
GOAL_HIT_RE = re.compile(r"\b(?:goal\s+(?:reached|achieved|met|completed|hit)|all\s+goals\s+(?:reached|done))\b", re.I)
GOAL_LEFT_RE = re.compile(r"\b(\d{1,6})\s*(?:tokens?|tkns?|tks?)\s+(?:left|remaining|to\s+go)\b", re.I)
SYSTEM_PREFIX_RE = re.compile(r"^(?:rules:|notice:|room subject changed to|welcome to|broadcaster has|the room is now)\b", re.I)
SENDER_COLON_RE = re.compile(r"^([a-zA-Z0-9_]{2,32})\s*:\s*(.+)$", re.S)

OBSERVER_JS = """() => {
    window.__chugliiEvents = [];
    const seen = new WeakSet();
    const collect = () => {
        document.querySelectorAll('.msg-text').forEach((el) => {
            if (seen.has(el)) return;
            seen.add(el);
            const raw = (el.innerText || '').trim();
            if (!raw || raw.length > 500) return;
            const row = el.closest('[data-testid], .pure-u-1-1') || el.parentElement;
            const senderEl = row ? row.querySelector('.username, [data-testid="username"], a[class*="user"]') : null;
            const sender = senderEl ? (senderEl.textContent || '').trim() : '';
            window.__chugliiEvents.push([sender, raw]);
        });
    };
    collect();
    const obs = new MutationObserver(collect);
    obs.observe(document.body, { childList: true, subtree: true });
}"""

BLOCKED_RESOURCE_TYPES = {"image", "media", "font", "stylesheet"}


def load_repo_dotenv() -> None:
    """Load missing env vars from backend/.env, frontend/.env, or .env."""
    repo_root = pathlib.Path(__file__).resolve().parents[2]
    for p in (repo_root / "backend" / ".env", repo_root / "frontend" / ".env", repo_root / ".env"):
        if not p.exists():
            continue
        for line in p.read_text(encoding="utf-8", errors="ignore").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            k = k.strip()
            v = v.strip().strip('"').strip("'")
            if k and not os.environ.get(k):
                os.environ[k] = v


def score_chat_text(text: str) -> tuple[int, int]:
    """Return (emoji_count, hype_score) without persisting any raw text."""
    if not text:
        return 0, 0
    emojis = 0
    letters = 0
    uppers = 0
    excl = 0
    for ch in text:
        cp = ord(ch)
        if 0x1F300 <= cp <= 0x1FAFF or 0x2600 <= cp <= 0x27BF:
            emojis += 1
        elif ch == "!":
            excl += 1
        elif ch.isalpha():
            letters += 1
            if ch.isupper():
                uppers += 1
    hype = emojis
    if excl >= 2:
        hype += 2
    elif excl == 1:
        hype += 1
    if letters >= 6 and (uppers / letters) >= 0.7:
        hype += 2
    hits = len(HYPE_RE.findall(text))
    if hits:
        hype += min(hits, 5)
    return emojis, min(hype, 15)


class BucketAggregator:
    def __init__(self, start_ts: float | None = None, max_buckets: int = 1080) -> None:
        self.start_ts = start_ts if start_ts is not None else time.time()
        self.max_buckets = max_buckets
        self.buckets: dict[int, dict] = {}
        self.last_goal_rem: int | None = None

    def _slot(self, ts: float | None = None) -> dict | None:
        t = ts if ts is not None else time.time()
        slot = (int(max(0.0, t - self.start_ts)) // 10) * 10
        if slot not in self.buckets:
            if len(self.buckets) >= self.max_buckets:
                return None
            self.buckets[slot] = {
                "tip_tokens": 0,
                "tippers": set(),
                "chatters": set(),
                "msg_count": 0,
                "emoji_count": 0,
                "hype_score": 0,
                "goal_hit": False,
                "viewers": 0,
            }
        return self.buckets[slot]

    def observe_line(self, sender: str, text: str, ts: float | None = None) -> None:
        text = (text or "").strip()
        if not text:
            return
        b = self._slot(ts)
        if b is None:
            return

        if GOAL_HIT_RE.search(text):
            b["goal_hit"] = True
            if sender in ("", "sys", "system") or SYSTEM_PREFIX_RE.match(text):
                return

        if text.lower().startswith("room subject changed to"):
            gm = GOAL_LEFT_RE.search(text)
            if gm:
                rem = int(gm.group(1))
                if self.last_goal_rem is not None and rem < self.last_goal_rem and rem == 0:
                    b["goal_hit"] = True
                self.last_goal_rem = rem
            return

        if SYSTEM_PREFIX_RE.match(text):
            return

        tm = TIP_RE.match(text) or TIP_ANY_RE.search(text)
        if tm:
            if tm.re is TIP_RE:
                tipper = sender or (tm.group(1) or "")
                tokens = int(tm.group(2))
            else:
                tipper = sender
                tokens = int(tm.group(1))
            if tokens > 0:
                b["tip_tokens"] += tokens
                if tipper:
                    b["tippers"].add(tipper.lower())
            return

        if not sender:
            sm = SENDER_COLON_RE.match(text)
            if sm:
                sender, text = sm.group(1), sm.group(2)

        b["msg_count"] += 1
        if sender:
            b["chatters"].add(sender.lower())
        emojis, hype = score_chat_text(text)
        b["emoji_count"] += emojis
        b["hype_score"] += hype

    def observe_viewers(self, count: int, ts: float | None = None) -> None:
        if count <= 0:
            return
        b = self._slot(ts)
        if b is not None and count > b["viewers"]:
            b["viewers"] = int(count)

    def totals(self) -> dict:
        return {
            "buckets": len(self.buckets),
            "tip_tokens": sum(b["tip_tokens"] for b in self.buckets.values()),
            "msg_count": sum(b["msg_count"] for b in self.buckets.values()),
            "emoji_count": sum(b["emoji_count"] for b in self.buckets.values()),
            "hype_score": sum(b["hype_score"] for b in self.buckets.values()),
            "goal_hits": sum(1 for b in self.buckets.values() if b["goal_hit"]),
            "max_viewers": max((b["viewers"] for b in self.buckets.values()), default=0),
        }

    def snapshot(self) -> list[dict]:
        out: list[dict] = []
        for slot in sorted(self.buckets):
            b = self.buckets[slot]
            row: dict = {"t": slot}
            if b["tip_tokens"]:
                row["tip_tokens"] = b["tip_tokens"]
            if b["tippers"]:
                row["unique_tippers"] = len(b["tippers"])
            if b["chatters"]:
                row["unique_chatters"] = len(b["chatters"])
            if b["msg_count"]:
                row["msg_count"] = b["msg_count"]
            if b["emoji_count"]:
                row["emoji_count"] = b["emoji_count"]
            if b["hype_score"]:
                row["hype_score"] = b["hype_score"]
            if b["goal_hit"]:
                row["goal_hit"] = True
            if b["viewers"]:
                row["viewers"] = b["viewers"]
            if len(row) > 1:
                out.append(row)
        return out


def fetch_cb_viewers(username: str) -> int:
    req = urllib.request.Request(
        f"https://www.cb.xxx/api/chatvideocontext/{username}/",
        headers={"User-Agent": "Mozilla/5.0", "Referer": f"https://www.cb.xxx/{username}/"},
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            data = json.loads(resp.read().decode("utf-8", "replace"))
            return int(data.get("num_viewers") or data.get("num_users") or 0)
    except Exception:
        return 0


def discover_live_rooms(limit: int) -> list[tuple[str, str]]:
    """Return [(username, filename), ...] prioritizing active DB channels,
    then filling up to `limit` from cb.xxx's affiliate onlinerooms list."""
    found: dict[str, str] = {}
    today = datetime.now(timezone.utc).strftime("%Y%m%d")
    url = os.environ.get("SUPABASE_URL", "").rstrip("/")
    key = os.environ.get("SUPABASE_SERVICE_ROLE_KEY", "")

    if url and key:
        headers = {"apikey": key, "Authorization": f"Bearer {key}", "User-Agent": "Mozilla/5.0"}
        try:
            req = urllib.request.Request(
                f"{url}/rest/v1/channels?is_paused=eq.false&room_status=eq.public&select=username&order=updated_at.desc&limit={max(limit * 3, 20)}",
                headers=headers,
            )
            with urllib.request.urlopen(req, timeout=15) as resp:
                for row in json.loads(resp.read().decode("utf-8", "replace")):
                    u = (row.get("username") or "").strip().lower()
                    if u and u not in found:
                        found[u] = f"{u}_live_{today}.mp4"
                        if len(found) >= limit:
                            break
        except Exception:
            pass

    if len(found) < limit:
        wm = os.environ.get("AFFILIATE_WM", "").strip()
        aff = f"https://www.cb.xxx/api/public/affiliates/onlinerooms/?format=json&limit={max(limit * 2, 20)}&client_ip=1.1.1.1"
        if wm:
            aff += f"&wm={urllib.parse.quote(wm)}"
        try:
            req = urllib.request.Request(aff, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req, timeout=15) as resp:
                rooms = [r for r in json.loads(resp.read().decode("utf-8", "replace")).get("results", []) if r.get("current_show") == "public"]
                rooms.sort(key=lambda r: int(r.get("num_users") or 0), reverse=True)
                for r in rooms:
                    u = (r.get("username") or "").strip().lower()
                    if u and u not in found:
                        found[u] = f"{u}_live_{today}.mp4"
                        if len(found) >= limit:
                            break
        except Exception:
            pass

    # Attach latest recording filename if one exists recently
    if url and key and found:
        headers = {"apikey": key, "Authorization": f"Bearer {key}", "User-Agent": "Mozilla/5.0"}
        for u in list(found):
            try:
                q = urllib.parse.quote(u, safe="")
                req = urllib.request.Request(
                    f"{url}/rest/v1/recordings?username=eq.{q}&select=filename&order=timestamp.desc&limit=1",
                    headers=headers,
                )
                with urllib.request.urlopen(req, timeout=8) as resp:
                    rows = json.loads(resp.read().decode("utf-8", "replace"))
                    if rows and rows[0].get("filename"):
                        found[u] = rows[0]["filename"]
            except Exception:
                pass

    return list(found.items())[:limit]


def merge_and_save_supabase(filename: str, username: str, new_buckets: list[dict]) -> int:
    if not new_buckets:
        return 0
    url = os.environ.get("SUPABASE_URL", "").rstrip("/")
    key = os.environ.get("SUPABASE_SERVICE_ROLE_KEY", "")
    if not url or not key:
        raise RuntimeError("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required")

    headers = {
        "apikey": key,
        "Authorization": f"Bearer {key}",
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0",
    }

    merged: dict[int, dict] = {}
    q = urllib.parse.quote(filename, safe="")
    try:
        req = urllib.request.Request(f"{url}/rest/v1/recording_engagement?filename=eq.{q}&limit=1", headers=headers)
        with urllib.request.urlopen(req, timeout=15) as resp:
            rows = json.loads(resp.read().decode("utf-8", "replace"))
            if rows and isinstance(rows[0].get("buckets"), list):
                for b in rows[0]["buckets"]:
                    if isinstance(b, dict) and "t" in b:
                        merged[int(b["t"])] = dict(b)
    except Exception:
        pass

    for b in new_buckets:
        slot = int(b["t"])
        cur = merged.setdefault(slot, {"t": slot})
        for k in ("tip_tokens", "unique_tippers", "unique_chatters", "msg_count", "emoji_count", "hype_score", "viewers"):
            if b.get(k):
                cur[k] = max(int(cur.get(k, 0)), int(b[k]))
        if b.get("goal_hit"):
            cur["goal_hit"] = True

    payload = {
        "filename": filename,
        "performer_username": username,
        "buckets": [merged[k] for k in sorted(merged)],
        "updated_at": datetime.now(timezone.utc).isoformat(),
    }
    headers["Prefer"] = "resolution=merge-duplicates,return=minimal"
    req = urllib.request.Request(
        f"{url}/rest/v1/recording_engagement?on_conflict=filename",
        data=json.dumps(payload).encode("utf-8"),
        headers=headers,
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=20) as resp:
        return resp.status


def _is_challenge_title(title: str) -> bool:
    t = (title or "").lower()
    return "just a moment" in t or "attention required" in t or "captcha" in t


def _open_room_tab(context, username: str, filename: str) -> dict | None:
    page = context.new_page()
    try:
        page.route(
            "**/*",
            lambda route: route.abort() if route.request.resource_type in BLOCKED_RESOURCE_TYPES else route.continue_(),
        )
        page.goto(f"https://www.cb.xxx/{username}/", wait_until="domcontentloaded", timeout=30000)
        if _is_challenge_title(page.title()):
            print(f"[sidecar:{username}] challenge page detected — closing tab cleanly.", flush=True)
            page.close()
            return None
        page.wait_for_timeout(3000)
        page.evaluate(OBSERVER_JS)
        return {
            "username": username,
            "filename": filename,
            "page": page,
            "agg": BucketAggregator(),
            "last_viewer_poll": 0.0,
        }
    except Exception as e:
        print(f"[sidecar:{username}] open skipped: {e}", flush=True)
        try:
            page.close()
        except Exception:
            pass
        return None


def _drain_tab(tab: dict) -> None:
    if time.time() - tab["last_viewer_poll"] >= 30:
        tab["agg"].observe_viewers(fetch_cb_viewers(tab["username"]))
        tab["last_viewer_poll"] = time.time()
    batch = tab["page"].evaluate("() => { const b = window.__chugliiEvents || []; window.__chugliiEvents = []; return b; }")
    for sender, text in batch or []:
        tab["agg"].observe_line(sender, text)


def _flush_tab(tab: dict) -> None:
    snaps = tab["agg"].snapshot()
    if not snaps:
        return
    try:
        st = merge_and_save_supabase(tab["filename"], tab["username"], snaps)
        print(f"[sidecar:{tab['username']}] HTTP {st} | {tab['agg'].totals()}", flush=True)
    except urllib.error.HTTPError as e:
        print(f"[sidecar:{tab['username']}] flush HTTP {e.code}", flush=True)


def run_single(username: str, filename: str, duration_sec: int, flush_every: int = 30) -> int:
    load_repo_dotenv()
    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        print("playwright not installed — install with: pip install playwright && playwright install chromium")
        return 2

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        context = browser.new_context()
        tab = _open_room_tab(context, username, filename)
        if tab is None:
            browser.close()
            return 3

        deadline = time.time() + duration_sec if duration_sec > 0 else float("inf")
        last_flush = time.time()
        while time.time() < deadline:
            _drain_tab(tab)
            if time.time() - last_flush >= flush_every:
                _flush_tab(tab)
                last_flush = time.time()
            time.sleep(2.0)

        _drain_tab(tab)
        _flush_tab(tab)
        browser.close()
    return 0


def run_auto(max_tabs: int, duration_sec: int, flush_every: int = 30, poll_rooms_sec: int = 60) -> int:
    load_repo_dotenv()
    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        print("playwright not installed — install with: pip install playwright && playwright install chromium")
        return 2

    tabs: dict[str, dict] = {}
    blocked: set[str] = set()
    deadline = time.time() + duration_sec if duration_sec > 0 else float("inf")
    last_flush = time.time()
    last_poll = 0.0

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        context = browser.new_context()
        try:
            while time.time() < deadline:
                if time.time() - last_poll >= poll_rooms_sec:
                    desired = discover_live_rooms(max_tabs + len(blocked))
                    for username, filename in desired:
                        if len(tabs) >= max_tabs:
                            break
                        if username in tabs or username in blocked:
                            continue
                        tab = _open_room_tab(context, username, filename)
                        if tab is not None:
                            tabs[username] = tab
                            print(f"[sidecar] watching {username} -> {filename} ({len(tabs)}/{max_tabs} tabs)", flush=True)
                        else:
                            blocked.add(username)
                    last_poll = time.time()

                for username in list(tabs):
                    try:
                        _drain_tab(tabs[username])
                    except Exception as e:
                        print(f"[sidecar:{username}] tab closed: {e}", flush=True)
                        _flush_tab(tabs[username])
                        try:
                            tabs[username]["page"].close()
                        except Exception:
                            pass
                        del tabs[username]

                if time.time() - last_flush >= flush_every:
                    for tab in list(tabs.values()):
                        _flush_tab(tab)
                    last_flush = time.time()

                time.sleep(2.0)
        finally:
            for tab in list(tabs.values()):
                try:
                    _drain_tab(tab)
                except Exception:
                    pass
                _flush_tab(tab)
            browser.close()
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description="Automatic multi-room live chat/tip/emoji/hype sidecar (no raw text stored)")
    ap.add_argument("--auto", action="store_true", help="Automatically discover and watch multiple live rooms in one shared browser")
    ap.add_argument("--max-tabs", type=int, default=6, help="Max concurrent tabs in --auto mode")
    ap.add_argument("--poll-rooms", type=int, default=60, help="Seconds between room discovery polls in --auto mode")
    ap.add_argument("--username", help="Single-room username")
    ap.add_argument("--filename", help="Single-room recording filename")
    ap.add_argument("--duration", type=int, default=300, help="Run duration in seconds (0 = run forever)")
    ap.add_argument("--flush-every", type=int, default=30)
    args = ap.parse_args()

    if args.auto:
        return run_auto(args.max_tabs, args.duration, args.flush_every, args.poll_rooms)
    if not args.username or not args.filename:
        ap.error("provide either --auto or both --username and --filename")
    return run_single(args.username, args.filename, args.duration, args.flush_every)


if __name__ == "__main__":
    raise SystemExit(main())
