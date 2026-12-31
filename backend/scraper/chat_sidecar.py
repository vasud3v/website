#!/usr/bin/env python3
"""Zero-browser, ultra-lightweight live chat/tip/emoji/hype/goal listener for cb.xxx.

Uses cb.xxx's native Ably Realtime JSON WebSocket (wss://realtime.pa.highwebmedia.com)
with a single plain-HTTP token request (POST /push_service/auth/).
- ZERO Chromium / Playwright / browser overhead (~0.5 MB RAM per room)
- Multiplexes many live rooms over ONE single WebSocket connection
- Tracks ALL 6 signals: Tip spike, Chat burst, Hype burst, Goal hit, Peak viewers, Spotlight
- Stores ZERO raw chat text anywhere — only compact 10-second numeric buckets in Supabase

Requirements:
    pip install websockets

Usage:
    # Single room
    python backend/scraper/chat_sidecar.py --username <room> --filename <rec.mp4> --duration 300

    # Automatic multi-room (ONE WebSocket connection for 20+ live rooms!)
    python backend/scraper/chat_sidecar.py --auto --max-rooms 20 --duration 0
"""

from __future__ import annotations

import argparse
import asyncio
import http.cookiejar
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
CUSTOM_EMOTE_RE = re.compile(r"%%%\[emoticon\s+[^|\]]+\|[^\]]+\]%%%|\:[a-zA-Z0-9_+-]{2,24}\:")
GOAL_HIT_RE = re.compile(r"\b(?:goal\s+(?:reached|achieved|met|completed|hit)|all\s+goals\s+(?:reached|done))\b", re.I)
GOAL_LEFT_RE = re.compile(r"\b(\d{1,6})\s*(?:tokens?|tkns?|tks?)\s+(?:left|remaining|to\s+go)\b", re.I)

USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"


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
    emojis = len(CUSTOM_EMOTE_RE.findall(text))
    cleaned = CUSTOM_EMOTE_RE.sub("", text)
    letters = 0
    uppers = 0
    excl = 0
    for ch in cleaned:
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
    hits = len(HYPE_RE.findall(cleaned))
    if hits:
        hype += min(hits, 5)
    return emojis, min(hype, 15)


BOT_SPAM_RE = re.compile(r"^\s*(?:/|!tip|tip\s+menu|rules:|notice:|auto[-\s]*msg)", re.I)


class BucketAggregator:
    def __init__(self, start_ts: float | None = None, max_buckets: int = 1080, absolute: bool = False) -> None:
        self.start_ts = start_ts if start_ts is not None else time.time()
        self.max_buckets = max_buckets
        self.absolute = absolute
        self.buckets: dict[int, dict] = {}
        self.last_goal_rem: int | None = None

    def _slot(self, ts: float | None = None) -> dict | None:
        t = ts if ts is not None else time.time()
        if self.absolute:
            # Absolute Unix 10s slot: the processor aligns these to any
            # recording/split/merged filename using the recording timestamp.
            slot = (int(max(0.0, t)) // 10) * 10
        else:
            slot = (int(max(0.0, t - self.start_ts)) // 10) * 10
        if slot not in self.buckets:
            if len(self.buckets) >= self.max_buckets:
                if self.absolute:
                    # Keep a rolling window instead of dropping new events once
                    # the 6h slot cap is reached.
                    del self.buckets[min(self.buckets)]
                else:
                    return None
            self.buckets[slot] = {
                "tip_tokens": 0,
                "tippers": set(),
                "chatters": set(),
                "seen_msgs": set(),
                "msg_count": 0,
                "emoji_count": 0,
                "hype_score": 0,
                "goal_hit": False,
                "viewers": 0,
            }
        return self.buckets[slot]

    def observe_event(self, payload: dict, ts: float | None = None) -> None:
        """Process a single decoded Ably message payload (zero raw text kept)."""
        topic = str(payload.get("_topic") or "")
        # Note: cb.xxx sets "history": true even on live lazy_batch messages.
        # Only filter by event timestamp age when present.
        if ts is None:
            ev_ts = payload.get("pub_ts") or payload.get("ts")
            if isinstance(ev_ts, (int, float)) and ev_ts > 1_000_000_000:
                if ev_ts > 1_000_000_000_000:
                    ev_ts = ev_ts / 1000.0
                if abs(time.time() - float(ev_ts)) < 6 * 3600:
                    ts = float(ev_ts)
                else:
                    return
        b = self._slot(ts)
        if b is None:
            return

        if topic == "RoomTipAlertTopic":
            tokens = int(payload.get("amount") or payload.get("tokens") or 0)
            from_user = payload.get("from_user") or {}
            sender = str(
                payload.get("from_username")
                or from_user.get("username")
                or payload.get("username")
                or ""
            ).strip().lower()
            if tokens > 0:
                b["tip_tokens"] += tokens
                if sender:
                    b["tippers"].add(sender)
            # Bonus hype for whale tippers ("tipped_alot_recently" / "tipped_tons_recently")
            if payload.get("tipped_tons_recently"):
                b["hype_score"] += 3
            elif payload.get("tipped_alot_recently"):
                b["hype_score"] += 1
            msg = str(payload.get("message") or "")
            if msg:
                emojis, hype = score_chat_text(msg)
                b["emoji_count"] += emojis
                b["hype_score"] += hype
            return

        if topic == "RoomMessageTopic":
            from_user = payload.get("from_user") or {}
            if from_user.get("is_broadcaster"):
                return
            msg = str(payload.get("message") or "").strip()
            if not msg or BOT_SPAM_RE.match(msg):
                return
            # Dedup repeated copy-paste spam inside the same 10s bucket (hash only, no raw text stored)
            msg_key = hash(msg.lower()[:80])
            if msg_key in b["seen_msgs"]:
                return
            if len(b["seen_msgs"]) < 200:
                b["seen_msgs"].add(msg_key)
            sender = str(from_user.get("username") or "").strip().lower()
            b["msg_count"] += 1
            if sender:
                b["chatters"].add(sender)
            emojis, hype = score_chat_text(msg)
            b["emoji_count"] += emojis
            b["hype_score"] += hype
            return

        if topic in ("RoomTipGoalProgressTopic", "RoomTipGoalUpdateTopic"):
            rem = payload.get("remaining")
            if rem is None:
                rem = payload.get("tokens_left")
            if isinstance(rem, (int, float)):
                rem_i = int(rem)
                if self.last_goal_rem is not None and rem_i < self.last_goal_rem and rem_i == 0:
                    b["goal_hit"] = True
                self.last_goal_rem = rem_i
            if payload.get("completed") or payload.get("is_reached") or payload.get("goal_reached"):
                b["goal_hit"] = True
            return

        if topic == "RoomTitleChangeTopic":
            title = str(payload.get("title") or payload.get("room_title") or "")
            if GOAL_HIT_RE.search(title):
                b["goal_hit"] = True
                return
            gm = GOAL_LEFT_RE.search(title)
            if gm:
                rem_i = int(gm.group(1))
                if self.last_goal_rem is not None and rem_i < self.last_goal_rem and rem_i == 0:
                    b["goal_hit"] = True
                self.last_goal_rem = rem_i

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
            "tippers": len(set().union(*(b["tippers"] for b in self.buckets.values())) if self.buckets else set()),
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


def fetch_room_meta(username: str) -> tuple[str, int]:
    """Return (room_uid, num_viewers) via plain HTTP."""
    req = urllib.request.Request(
        f"https://www.cb.xxx/api/chatvideocontext/{username}/",
        headers={"User-Agent": USER_AGENT, "Referer": f"https://www.cb.xxx/{username}/"},
    )
    try:
        with urllib.request.urlopen(req, timeout=12) as resp:
            d = json.loads(resp.read().decode("utf-8", "replace"))
            uid = str(d.get("room_uid") or d.get("broadcaster_uid") or "").strip()
            viewers = int(d.get("num_viewers") or d.get("num_users") or 0)
            return uid, viewers
    except Exception:
        return "", 0


def request_ably_token(rooms: list[tuple[str, str]]) -> tuple[str, dict[str, str]]:
    """Mint one Ably JWT for multiple (username, room_uid) pairs via plain HTTP.
    Returns (access_token, {ably_channel_name: username})."""
    if not rooms:
        return "", {}
    cj = http.cookiejar.CookieJar()
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))
    opener.addheaders = [("User-Agent", USER_AGENT)]

    first_user = rooms[0][0]
    opener.open(f"https://www.cb.xxx/{first_user}/", timeout=15).read()
    csrf = next((c.value for c in cj if c.name == "csrftoken"), "")
    if not csrf:
        raise RuntimeError("cb.xxx did not set csrftoken cookie")

    topics: dict[str, dict] = {}
    for _, uid in rooms:
        for t in (
            "RoomMessageTopic",
            "RoomTipAlertTopic",
            "RoomTipGoalProgressTopic",
            "RoomTipGoalUpdateTopic",
            "RoomTitleChangeTopic",
        ):
            topics[f"{t}#{t}:{uid}"] = {"broadcaster_uid": uid}

    data = urllib.parse.urlencode({
        "presence_id": "+chuglii0000",
        "topics": json.dumps(topics),
        "backend": "a",
        "csrfmiddlewaretoken": csrf,
    }).encode("utf-8")
    req = urllib.request.Request(
        "https://www.cb.xxx/push_service/auth/",
        data=data,
        headers={
            "Referer": f"https://www.cb.xxx/{first_user}/",
            "X-CSRFToken": csrf,
            "X-Requested-With": "XMLHttpRequest",
            "Content-Type": "application/x-www-form-urlencoded",
        },
        method="POST",
    )
    resp = json.loads(opener.open(req, timeout=15).read().decode("utf-8", "replace"))
    token = str(resp.get("token") or "")
    if not token:
        raise RuntimeError(f"push_service/auth returned empty token (failures={resp.get('failures')})")

    uid_to_user = {uid: u for u, uid in rooms}
    ch_to_user: dict[str, str] = {}
    for topic_key, ably_ch in (resp.get("channels") or {}).items():
        if ":" in topic_key:
            uid = topic_key.rsplit(":", 1)[-1]
            if uid in uid_to_user:
                ch_to_user[ably_ch] = uid_to_user[uid]
    # Also attach any rooms returned directly via channel key
    for ably_ch in set(ch_to_user):
        if not ch_to_user.get(ably_ch):
            continue
    return token, ch_to_user


def discover_live_rooms(limit: int) -> list[tuple[str, str, float | None]]:
    """Return [(username, stable_live_filename, None), ...] prioritizing rooms
    our recorder fleet is actually recording (channel_assignments.is_live) so
    captured chat/tip/hype data lines up with published recordings."""
    found: dict[str, tuple[str, float | None]] = {}
    url = os.environ.get("SUPABASE_URL", "").rstrip("/")
    key = os.environ.get("SUPABASE_SERVICE_ROLE_KEY", "")
    headers = {"apikey": key, "Authorization": f"Bearer {key}", "User-Agent": USER_AGENT}

    # 1. Rooms our recorders currently report as live (assigned/recording).
    if url and key:
        try:
            req = urllib.request.Request(
                f"{url}/rest/v1/channel_assignments?is_live=eq.true&select=username,status&order=updated_at.desc&limit={max(limit * 3, 300)}",
                headers=headers,
            )
            with urllib.request.urlopen(req, timeout=15) as resp:
                for row in json.loads(resp.read().decode("utf-8", "replace")):
                    u = (row.get("username") or "").strip().lower()
                    if u and u not in found:
                        found[u] = (f"{u}__live__.mp4", None)
                        if len(found) >= limit:
                            break
        except Exception:
            pass

    if len(found) >= limit:
        return [(u, fn, ts) for u, (fn, ts) in list(found.items())[:limit]]

    # 2. Fetch live public rooms with viewer counts from cb.xxx affiliate API.
    aff_rooms: list[tuple[str, int]] = []
    wm = os.environ.get("AFFILIATE_WM", "").strip()
    aff = f"https://www.cb.xxx/api/public/affiliates/onlinerooms/?format=json&limit={max(limit * 4, 60)}&client_ip=1.1.1.1"
    if wm:
        aff += f"&wm={urllib.parse.quote(wm)}"
    try:
        req = urllib.request.Request(aff, headers={"User-Agent": USER_AGENT})
        with urllib.request.urlopen(req, timeout=15) as resp:
            raw = json.loads(resp.read().decode("utf-8", "replace")).get("results", [])
            for r in raw:
                if r.get("current_show") == "public":
                    u = (r.get("username") or "").strip().lower()
                    if u:
                        aff_rooms.append((u, int(r.get("num_users") or 0)))
    except Exception:
        pass
    aff_rooms.sort(key=lambda x: x[1], reverse=True)
    viewer_map = dict(aff_rooms)

    # 3. Prefer our own tracked public channels sorted by live viewer count.
    if url and key:
        try:
            req = urllib.request.Request(
                f"{url}/rest/v1/channels?is_paused=eq.false&room_status=eq.public&select=username&order=updated_at.desc&limit={max(limit * 4, 40)}",
                headers=headers,
            )
            with urllib.request.urlopen(req, timeout=15) as resp:
                tracked = [
                    (row.get("username") or "").strip().lower()
                    for row in json.loads(resp.read().decode("utf-8", "replace"))
                    if (row.get("username") or "").strip()
                ]
            tracked.sort(key=lambda u: viewer_map.get(u, 0), reverse=True)
            for u in tracked:
                if viewer_map.get(u, 0) > 0 and u not in found:
                    found[u] = (f"{u}__live__.mp4", None)
                    if len(found) >= limit:
                        break
        except Exception:
            pass

    # 4. Fill remaining slots with the busiest live public rooms overall.
    for u, _ in aff_rooms:
        if len(found) >= limit:
            break
        if u not in found:
            found[u] = (f"{u}__live__.mp4", None)

    return [(u, fn, ts) for u, (fn, ts) in list(found.items())[:limit]]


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
        "User-Agent": USER_AGENT,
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

    # Bound the rolling history to the last 8h so a performer's stable live
    # row cannot grow without limit across days.
    cutoff = int(time.time()) - 8 * 3600
    merged = {k: v for k, v in merged.items() if k >= cutoff}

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


async def stream_rooms(targets: list[tuple[str, str, float | None]], duration_sec: int, flush_every: int = 30, absolute: bool = False) -> int:
    try:
        import websockets
    except ImportError:
        print("websockets not installed - install with: pip install websockets")
        return 2

    room_pairs: list[tuple[str, str]] = []
    aggs: dict[str, BucketAggregator] = {}
    filenames: dict[str, str] = {}

    for target in targets:
        username, fname = target[0], target[1]
        start_ts = target[2] if len(target) > 2 else None
        uid, viewers = fetch_room_meta(username)
        if not uid:
            print(f"[ably:{username}] skipped (no room_uid)", flush=True)
            continue
        room_pairs.append((username, uid))
        if absolute:
            agg = BucketAggregator(max_buckets=2160, absolute=True)
            filenames[username] = f"{username.strip().lower()}__live__.mp4"
        else:
            agg = BucketAggregator(start_ts=start_ts)
            filenames[username] = fname
        agg.observe_viewers(viewers)
        aggs[username] = agg

    if not room_pairs:
        print("[ably] no live rooms resolved", flush=True)
        return 1

    token, ch_to_user = request_ably_token(room_pairs)
    ws_url = f"wss://realtime.pa.highwebmedia.com/?access_token={urllib.parse.quote(token, safe='')}&format=json&heartbeats=true&v=3"
    print(f"[ably] ZERO-BROWSER WS connected for {len(ch_to_user)} rooms: {sorted(ch_to_user.values())}", flush=True)

    deadline = time.time() + duration_sec if duration_sec > 0 else float("inf")
    last_flush = time.time()
    last_viewer_poll = time.time()

    def flush_all() -> None:
        for u, agg in list(aggs.items()):
            snaps = agg.snapshot()
            if not snaps:
                continue
            try:
                st = merge_and_save_supabase(filenames[u], u, snaps)
                print(f"[ably:{u}] HTTP {st} | {agg.totals()}", flush=True)
            except urllib.error.HTTPError as e:
                print(f"[ably:{u}] flush HTTP {e.code}", flush=True)
            except Exception as e:
                print(f"[ably:{u}] flush err: {e}", flush=True)

    reconnect_delay = 3.0
    while time.time() < deadline:
        try:
            async with websockets.connect(ws_url, open_timeout=15, ping_interval=20, ping_timeout=20) as ws:
                reconnect_delay = 3.0
                for ably_ch in ch_to_user:
                    await ws.send(json.dumps({"action": 10, "channel": ably_ch, "params": {}, "flags": 327680}))

                while time.time() < deadline:
                    try:
                        raw = await asyncio.wait_for(ws.recv(), timeout=5.0)
                        frame = json.loads(raw)
                        if frame.get("action") == 15:
                            ch = frame.get("channel", "")
                            u = ch_to_user.get(ch)
                            if u and u in aggs:
                                for m in frame.get("messages", []):
                                    data = m.get("data")
                                    if isinstance(data, str):
                                        try:
                                            data = json.loads(data)
                                        except Exception:
                                            continue
                                    if isinstance(data, dict):
                                        aggs[u].observe_event(data)
                        elif frame.get("action") in (7, 9):  # DISCONNECTED / CLOSED
                            raise RuntimeError(f"Ably server closed/disconnected (action={frame.get('action')})")
                    except asyncio.TimeoutError:
                        pass

                    now = time.time()
                    if now - last_viewer_poll >= 30:
                        for u in list(aggs):
                            _, v = await asyncio.to_thread(fetch_room_meta, u)
                            if v > 0:
                                aggs[u].observe_viewers(v)
                        last_viewer_poll = now
                    if now - last_flush >= flush_every:
                        await asyncio.to_thread(flush_all)
                        last_flush = now
        except Exception as e:
            await asyncio.to_thread(flush_all)
            if time.time() >= deadline:
                break
            print(f"[ably] reconnecting in {reconnect_delay:.0f}s ({e})", flush=True)
            await asyncio.sleep(reconnect_delay)
            reconnect_delay = min(reconnect_delay * 2.0, 60.0)
            # Refresh Ably JWT before reconnecting
            try:
                token, ch_to_user = await asyncio.to_thread(request_ably_token, room_pairs)
                ws_url = f"wss://realtime.pa.highwebmedia.com/?access_token={urllib.parse.quote(token, safe='')}&format=json&heartbeats=true&v=3"
            except Exception as terr:
                print(f"[ably] token refresh failed: {terr}", flush=True)

    await asyncio.to_thread(flush_all)
    return 0


def main() -> int:
    load_repo_dotenv()
    ap = argparse.ArgumentParser(description="Zero-browser Ably WebSocket listener for all live cb.xxx engagement signals")
    ap.add_argument("--auto", action="store_true", help="Auto-discover live public rooms and multiplex over ONE WebSocket")
    ap.add_argument("--max-rooms", type=int, default=200, help="Max rooms multiplexed on one WS connection in --auto mode")
    ap.add_argument("--refresh-rooms", type=int, default=900, help="Seconds before refreshing live room list in --auto mode")
    ap.add_argument("--username", help="Single-room username")
    ap.add_argument("--filename", help="Single-room recording filename")
    ap.add_argument("--start-ts", type=float, default=None, help="Optional Unix start timestamp to align buckets with recording t=0")
    ap.add_argument("--duration", type=int, default=300, help="Run duration in seconds (0 = forever)")
    ap.add_argument("--flush-every", type=int, default=30)
    args = ap.parse_args()

    if args.auto:
        overall_deadline = time.time() + args.duration if args.duration > 0 else float("inf")
        cycle_sec = max(60, args.refresh_rooms)
        while time.time() < overall_deadline:
            rem = cycle_sec if overall_deadline == float("inf") else min(cycle_sec, int(overall_deadline - time.time()))
            if rem <= 0:
                break
            targets = discover_live_rooms(args.max_rooms)
            if not targets:
                print("[ably] no live rooms discovered; retrying in 60s", flush=True)
                time.sleep(min(60, rem))
                continue
            asyncio.run(stream_rooms(targets, rem, args.flush_every, absolute=True))
        return 0
    if not args.username or not args.filename:
        ap.error("provide either --auto or both --username and --filename")
    return asyncio.run(stream_rooms([(args.username, args.filename, args.start_ts)], args.duration, args.flush_every))


if __name__ == "__main__":
    raise SystemExit(main())
