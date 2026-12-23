"""Live dry-run test of the porna91 source: listing parse + detail enrich + playback.
Writes nothing to the database."""
import sys, json
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[3]  # backend/
sys.path.insert(0, str(PROJECT_ROOT))

from scraper.categories.chinese.sources import porna91

print("=== scrape_listing('new_update', 1) ===")
cards, total = porna91.scrape_listing("new_update", 1)
print(f"items: {len(cards)}  total_pages_hint: {total}")
for c in cards[:3]:
    print(json.dumps({k: c.get(k) for k in ('source_post_id','title','thumbnail_url','duration_formatted','tags','published_at')}, ensure_ascii=False)[:400])

print("\n=== enrich_detail(first card) ===")
if cards:
    enriched = porna91.enrich_detail(dict(cards[0]))
    keys = ('source_post_id','title','full_video_url','duration_seconds','duration_formatted','tags','published_at','zone_name_cn')
    for k in keys:
        v = enriched.get(k)
        print(f"  {k}: {str(v)[:150]}")
    print("  raw_payload:", json.dumps(enriched.get('raw_payload'), ensure_ascii=False)[:300])
