import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[3]))  # backend/

from scraper.db import get_chinese_videos

rows = get_chinese_videos(source_site="porna91", limit=50)
print(f"porna91 rows returned: {len(rows)}")
if rows:
    r = rows[0]
    for k in ("id","source_site","source_post_id","title","title_en","full_video_url","duration_formatted","quality_label","tags","category_id","published_at"):
        v = str(r.get(k))[:110]
        print(f"  {k}: {v}")
    # sanity: all rows are porna91, ids unique
    sites = {x.get("source_site") for x in rows}
    ids = [x.get("source_post_id") for x in rows]
    print("  sites:", sites, "| unique ids:", len(ids) == len(set(ids)))

# confirm isolation: total row count via RPC with site filter vs no filter would need
# separate counts; at minimum verify a 95da-only read does not include porna91 ids
allrows = get_chinese_videos(limit=200)
porna_in_all = [x for x in allrows if x.get("source_site") == "porna91"]
print(f"unfiltered read (limit 200): porna91 rows visible = {len(porna_in_all)}")
