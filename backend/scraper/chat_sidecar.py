#!/usr/bin/env python3
"""Optional live chat/tip/emoji/hype engagement sidecar for cb.xxx rooms.

Aggregates observed room chat DOM events into compact 10-second buckets
(matching database.EngagementBucket) and merges them into Supabase
`public.recording_engagement`. Zero raw chat text is ever stored.

Requirements (optional — not needed by Go recorders):
    pip install playwright
    playwright install chromium

Usage:
    python backend/scraper/chat_sidecar.py --username <room> --filename <rec.mp4> --duration 300

Note: If a page displays a Cloudflare/CAPTCHA challenge, this script stops
immediately and exits cleanly without attempting to bypass it.
"""

from __future__ import annotations

import argparse
import json
import os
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
TIP_RE = re.compile(r"\btipped\s+(\d{1,6})\s+tokens?\b", re.I)
GOAL_HIT_RE = re.compile(r"\b(?:goal\s+(?:reached|achieved|met|completed|hit)|all\s+goals\s+(?:reached|done))\b", re.I)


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
        b = self._slot(ts)
        if b is None:
            return
        if GOAL_HIT_RE.search(text):
            b["goal_hit"] = True
            if sender in ("", "sys", "system"):
                return
        tm = TIP_RE.search(text)
        if tm:
            tokens = int(tm.group(1))
            if tokens > 0:
                b["tip_tokens"] += tokens
                if sender:
                    b["tippers"].add(sender)
            return
        b["msg_count"] += 1
        if sender:
            b["chatters"].add(sender)
        emojis, hype = score_chat_text(text)
        b["emoji_count"] += emojis
        b["hype_score"] += hype

    def observe_viewers(self, count: int, ts: float | None = None) -> None:
        if count <= 0:
            return
        b = self._slot(ts)
        if b is not None and count > b["viewers"]:
            b["viewers"] = int(count)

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

    # Fetch existing buckets so we merge with recorder viewer/goal buckets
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


def run_sidecar(username: str, filename: str, duration_sec: int, flush_every: int = 30) -> int:
    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        print("playwright not installed — install with: pip install playwright && playwright install chromium")
        return 2

    agg = BucketAggregator()
    room_url = f"https://www.cb.xxx/{username}/"
    last_flush = time.time()

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        page = browser.new_page()
        page.goto(room_url, wait_until="domcontentloaded", timeout=30000)

        title = (page.title() or "").lower()
        if "just a moment" in title or "attention required" in title or "captcha" in title:
            print(f"BLOCKED: {room_url} returned a challenge page ({page.title()!r}); stopping cleanly.")
            browser.close()
            return 3

        # Observe incoming chat rows inside the standard DOM without persisting raw text.
        page.evaluate("""() => {
            window.__chugliiEvents = [];
            const seen = new WeakSet();
            const obs = new MutationObserver(() => {
                document.querySelectorAll('[data-testid="chat-message"], .msg-text, .pure-u-1-1').forEach((el) => {
                    if (seen.has(el)) return;
                    seen.add(el);
                    const raw = (el.innerText || '').trim();
                    if (!raw || raw.length > 500) return;
                    const senderEl = el.querySelector('.username, [data-testid="username"]');
                    const sender = senderEl ? (senderEl.textContent || '').trim() : '';
                    window.__chugliiEvents.push([sender, raw]);
                });
            });
            obs.observe(document.body, { childList: true, subtree: true });
        }""")

        deadline = time.time() + duration_sec
        while time.time() < deadline:
            time.sleep(2.0)
            batch = page.evaluate("() => { const b = window.__chugliiEvents || []; window.__chugliiEvents = []; return b; }")
            for sender, text in batch or []:
                agg.observe_line(sender, text)
            if time.time() - last_flush >= flush_every:
                snaps = agg.snapshot()
                if snaps:
                    try:
                        st = merge_and_save_supabase(filename, username, snaps)
                        print(f"[sidecar] flushed {len(snaps)} buckets (HTTP {st})", flush=True)
                    except urllib.error.HTTPError as e:
                        print(f"[sidecar] flush HTTP {e.code}", flush=True)
                last_flush = time.time()

        browser.close()

    snaps = agg.snapshot()
    if snaps:
        st = merge_and_save_supabase(filename, username, snaps)
        print(f"[sidecar] final flush {len(snaps)} buckets (HTTP {st})", flush=True)
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description="Live chat/tip/emoji/hype engagement sidecar (no raw text stored)")
    ap.add_argument("--username", required=True)
    ap.add_argument("--filename", required=True)
    ap.add_argument("--duration", type=int, default=300)
    ap.add_argument("--flush-every", type=int, default=30)
    args = ap.parse_args()
    return run_sidecar(args.username, args.filename, args.duration, args.flush_every)


if __name__ == "__main__":
    raise SystemExit(main())
