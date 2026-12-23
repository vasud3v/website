"""Broader live verification for the porna91 source (no DB writes)."""
import sys, json
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(PROJECT_ROOT))

from scraper.categories.chinese.sources import porna91

failures = []

# 1) every default category, page 1
for cat in porna91.DEFAULT_CATEGORIES:
    try:
        items, total = porna91.scrape_listing(cat, 1)
        ok = len(items) > 0
        missing_thumb = sum(1 for i in items if not i["thumbnail_url"])
        missing_dur = sum(1 for i in items if not i["duration_seconds"])
        print(f"[OK ] {cat:16s} items={len(items):2d} total_pages={total} no_thumb={missing_thumb} no_dur={missing_dur}")
        if not ok:
            failures.append(f"{cat}: 0 items")
    except Exception as e:
        print(f"[FAIL] {cat}: {e}")
        failures.append(f"{cat}: {e}")

# 2) page 2 of one category (pagination)
items2, _ = porna91.scrape_listing("new_update", 2)
print(f"[OK ] new_update page2 items={len(items2)}")
if len(items2) == 0:
    failures.append("new_update page2: 0 items")

# 3) search
try:
    s_items, s_total = porna91.scrape_search("熟女", 1)
    print(f"[OK ] search '熟女' items={len(s_items)} total_pages={s_total}")
    if not s_items:
        failures.append("search: 0 items")
except Exception as e:
    print(f"[FAIL] search: {e}")
    failures.append(f"search: {e}")

# 4) enrich 2 items incl. playback
ids = [c["source_post_id"] for c in items2[:2]]
for vid in ids:
    card = next(c for c in items2 if c["source_post_id"] == vid)
    en = porna91.enrich_detail(dict(card))
    has_stream = bool(en.get("full_video_url"))
    print(f"[{'OK ' if has_stream else 'WARN'}] enrich {vid}: stream={'yes' if has_stream else 'NO'} dur={en.get('duration_formatted')} tags={len(en.get('tags') or [])}")
    if not has_stream:
        failures.append(f"enrich {vid}: no stream")

# 5) duration parser edge cases
cases = {"23:17": 1397, "2:46:46": 10006, "45": 45, "PT23M17S": 1397, "PT1H30M": 5400, "garbage": None, None: None}
for raw, want in cases.items():
    got = porna91.parse_iso8601_duration(raw) if str(raw).startswith("PT") else porna91.parse_hhmmss_to_seconds(raw)
    status = "OK " if got == want else "FAIL"
    print(f"[{status}] parse {raw!r} -> {got} (want {want})")
    if got != want:
        failures.append(f"parse {raw!r}")

# 6) dead/invalid video handling
fake = {"source_post_id": "99999999", "title": "x", "detail_url": porna91.DETAIL_URL.format(vid="99999999")}
en = porna91.enrich_detail(fake)
print(f"[{'OK ' if en.get('dead') else 'WARN'}] dead-video marking: dead={en.get('dead')}")
if not en.get("dead"):
    failures.append("dead video not marked")

print("\nFAILURES:", failures if failures else "none")
sys.exit(1 if failures else 0)
