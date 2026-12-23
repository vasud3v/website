"""One-off: re-enrich + re-upsert stored porna91 rows so durations/tags land
(after the polish fix), and report distinct source_site values."""
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[3]))  # backend/

from scraper.categories.chinese.sources import porna91
from scraper.categories.chinese.polish import polish_chinese_record
from scraper.db import upsert_chinese_videos_batch, get_chinese_videos

stored = get_chinese_videos(source_site="porna91", limit=200)
by_id = {r["source_post_id"]: r for r in stored}
print(f"stored porna91 rows: {len(stored)}")
print("missing duration now:", sum(1 for r in stored if not r.get("duration_formatted")))

# distinct sites across the whole table (bounded read)
allrows = get_chinese_videos(limit=1000)
sites = {}
for r in allrows:
    sites[r.get("source_site")] = sites.get(r.get("source_site"), 0) + 1
print("distinct source_site values (sampled 1000):", sites)

# re-enrich rows that lack duration
targets = [rid for rid, r in by_id.items() if not r.get("duration_formatted")]
print(f"re-enriching {len(targets)} rows")
if targets:
    cards, _ = porna91.scrape_listing("hd", 1)
    c2, _ = porna91.scrape_listing("hd", 2)
    cards.extend(c2)
    match = [c for c in cards if c["source_post_id"] in targets]
    records = []
    for c in match:
        en = porna91.enrich_detail(dict(c))
        if not en.get("dead"):
            records.append(polish_chinese_record(en))
    if records:
        upsert_chinese_videos_batch(records)
        print(f"re-upserted {len(records)} rows")
        check = get_chinese_videos(source_site="porna91", limit=200)
        print("missing duration after:", sum(1 for r in check if not r.get("duration_formatted")))
