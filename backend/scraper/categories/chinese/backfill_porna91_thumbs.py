"""One-off backfill: rewrite porna91 thumbnails from auth-signed expiring hosts
(expose.eisees.com / pic.hfdqcn.cn) to the stable unsigned new2.hfdqcn.cn CDN,
preferring the .webp variant when it exists. Every candidate is verified
(HTTP 200 + image body) before the row is patched."""
import sys
import re
import time
from pathlib import Path
import httpx

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))  # backend/

from scraper.db import get_chinese_videos, upsert_chinese_videos_batch

NEW_HOST = "https://new2.hfdqcn.cn"
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

rows = get_chinese_videos(source_site="porna91", limit=500)
print(f"rows: {len(rows)}")

client = httpx.Client(headers={"User-Agent": UA}, timeout=20, follow_redirects=True)

def verify(u: str) -> bool:
    try:
        r = client.get(u)
        ct = r.headers.get("content-type", "")
        return r.status_code == 200 and r.content and ("image" in ct or "octet-stream" in ct)
    except Exception:
        return False

fixed, failed = 0, 0
pending = []
for r in rows:
    t = r.get("thumbnail_url") or ""
    path = re.match(r"https?://[^/]+(/[^?]+)", t)
    if not path:
        failed += 1
        continue
    p = path.group(1)
    candidates = [NEW_HOST + p + ".webp", NEW_HOST + p]
    # already-rewritten rows: verify as-is, just try adding .webp
    if t.startswith(NEW_HOST):
        candidates = [NEW_HOST + p + ".webp", NEW_HOST + p] if not p.endswith(".webp") else [NEW_HOST + p]
    chosen = None
    for c in candidates:
        if verify(c):
            chosen = c
            break
    if not chosen:
        print(f"  FAIL {r['source_post_id']}: no working candidate for {t[:90]}")
        failed += 1
        continue
    if chosen != t:
        updated = dict(r)
        updated["thumbnail_url"] = chosen
        updated["clean_thumbnail_url"] = chosen
        pending.append(updated)
        fixed += 1
    if len(pending) >= 25:
        upsert_chinese_videos_batch(pending)
        pending = []
    time.sleep(0.15)

if pending:
    upsert_chinese_videos_batch(pending)

print(f"rewritten: {fixed}, failed: {failed}, unchanged-already-good: {len(rows)-fixed-failed}")

# final audit: re-read and confirm every row loads
check = get_chinese_videos(source_site="porna91", limit=500)
bad = []
for r in check:
    t = r.get("thumbnail_url") or ""
    if not verify(t):
        bad.append(r["source_post_id"])
print(f"final audit: {len(check)-len(bad)}/{len(check)} thumbnails load; dead: {bad[:10]}")
