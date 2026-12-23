"""
Standalone ingestion runner for the 91porna.com source (chinese category).

Crawls listing categories page-by-page, dedupes against the shared known-ID
ledger, enriches detail pages (duration/tags/signed HLS) concurrently, polishes
records via the shared chinese polisher, and upserts strictly into
scraper.chinese_videos with source_site='porna91'.

Usage:
  python backend/scraper/categories/chinese/run_porna91.py --pages 2 --category new_update
  python backend/scraper/categories/chinese/run_porna91.py --daemon
"""
import os
import sys
import time
import random
import argparse
import threading
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from pathlib import Path

CURRENT_DIR = Path(__file__).resolve().parent
CATEGORIES_DIR = CURRENT_DIR.parent
SCRAPER_DIR = CATEGORIES_DIR.parent
PROJECT_ROOT = SCRAPER_DIR.parent

for p in [str(PROJECT_ROOT), str(SCRAPER_DIR), str(CURRENT_DIR)]:
    if p not in sys.path:
        sys.path.insert(0, p)

try:
    from scraper.categories.chinese.sources import porna91
    from scraper.categories.chinese.polish import polish_chinese_record
    from scraper.categories.chinese.translate import save_cache as save_translation_cache
    from scraper.categories.listing_errors import ListingUnavailable
    from scraper.db import upsert_chinese_videos_batch
    from scraper import progress, budget
except ImportError:
    from categories.chinese.sources import porna91
    from categories.chinese.polish import polish_chinese_record
    from categories.chinese.translate import save_cache as save_translation_cache
    from categories.listing_errors import ListingUnavailable
    from db import upsert_chinese_videos_batch
    import progress, budget

SITE_KEY = porna91.SOURCE_SITE
KNOWN_IDS_FILE = CURRENT_DIR / "porna91_known_ids.json"
CHECKPOINT_FILE = CURRENT_DIR / "porna91_checkpoint.json"
MAX_PAGES_DEFAULT = 400
ENRICH_WORKERS = 6


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def load_known_ids():
    ids = progress.load_known_ids(SITE_KEY, KNOWN_IDS_FILE, prefix=True, limit=200000)
    return ids


def save_local_ids(known_ids):
    progress.save_known_ids(KNOWN_IDS_FILE, known_ids)


def mark_ids_stored(new_ids):
    """Central ledger write — only after a successful upsert."""
    if new_ids:
        try:
            progress.mark_known_ids(new_ids, status="stored")
        except Exception as e:
            print(f"  ledger mark error: {e}")


def load_checkpoint():
    return progress.load_checkpoint(
        "porna91_checkpoint", CHECKPOINT_FILE,
        {f"{SITE_KEY}:{cid}": {"current_page": 1} for cid in porna91.DEFAULT_CATEGORIES},
    )


def save_checkpoint(state):
    state["timestamp"] = time.strftime("%Y-%m-%d %H:%M:%S")
    progress.save_checkpoint("porna91_checkpoint", state, CHECKPOINT_FILE)


def crawl_category(category_id: str, pages: int, known_ids: set, enrich: bool = True) -> dict:
    stats = {"category": category_id, "pages": 0, "seen": 0, "new": 0, "ingested": 0, "errors": 0}
    checkpoint = load_checkpoint()
    key = f"{SITE_KEY}:{category_id}"
    state = checkpoint.setdefault(key, {"current_page": 1})
    start_page = int(state.get("current_page") or 1)

    for page_num in range(start_page, start_page + max(1, pages)):
        try:
            cards, total_pages = porna91.scrape_listing(category_id, page_num)
        except ListingUnavailable as e:
            print(f"  [{category_id}] page {page_num}: listing unavailable ({e}); stopping category")
            stats["errors"] += 1
            break
        except Exception as e:
            print(f"  [{category_id}] page {page_num}: scrape error {e}")
            stats["errors"] += 1
            continue

        stats["pages"] += 1
        if not cards:
            print(f"  [{category_id}] page {page_num}: end of listing")
            state["current_page"] = 1  # wrap for the next run
            break

        fresh = []
        new_ids = []
        for card in cards:
            k = f"{SITE_KEY}:video:{card['source_post_id']}"
            stats["seen"] += 1
            if k in known_ids:
                continue
            known_ids.add(k)
            new_ids.append(card["source_post_id"])
            fresh.append(card)
        stats["new"] += len(fresh)

        if fresh and enrich:
            with ThreadPoolExecutor(max_workers=ENRICH_WORKERS) as pool:
                futures = {pool.submit(porna91.enrich_detail, item): item for item in fresh}
                enriched = []
                for fut in as_completed(futures):
                    try:
                        enriched.append(fut.result())
                    except Exception as e:
                        print(f"  [{category_id}] enrich error: {e}")
        else:
            enriched = fresh

        records = []
        for item in enriched:
            if item.get("dead"):
                continue
            try:
                records.append(polish_chinese_record(item))
            except Exception as e:
                print(f"  [{category_id}] polish error {item.get('source_post_id')}: {e}")
        if records:
            try:
                upsert_chinese_videos_batch(records)
                stats["ingested"] += len(records)
                mark_ids_stored(new_ids)
                print(f"  [{category_id}] page {page_num}: ingested {len(records)}")
            except Exception as e:
                print(f"  [{category_id}] upsert error: {e}")
        else:
            print(f"  [{category_id}] page {page_num}: 0 new")

        save_local_ids(known_ids)
        state["current_page"] = page_num + 1
        save_checkpoint(checkpoint)
        time.sleep(random.uniform(1.0, 2.5))
    return stats


def run(pages: int, categories=None, enrich: bool = True) -> None:
    categories = categories or porna91.DEFAULT_CATEGORIES
    known_ids = load_known_ids()
    for cid in categories:
        if not porna91.category_info(cid):
            print(f"Skipping unknown category {cid}")
            continue
        print(f"=== {cid} ===")
        stats = crawl_category(cid, pages, known_ids, enrich=enrich)
        print(f"  done: {stats}")
    save_local_ids(known_ids)
    try:
        save_translation_cache()
    except Exception:
        pass


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="91porna.com ingestion (chinese category)")
    parser.add_argument("--pages", type=int, default=2)
    parser.add_argument("--category", type=str, default=None, help="single listing category")
    parser.add_argument("--no-enrich", action="store_true", help="skip detail/playback enrichment")
    parser.add_argument("--daemon", action="store_true", help="loop forever")
    args = parser.parse_args()

    cats = [args.category] if args.category else None
    if args.daemon:
        while True:
            print(f"[porna91] run start {_now_iso()}")
            run(pages=args.pages, categories=cats, enrich=not args.no_enrich)
            print(f"[porna91] run done {_now_iso()}; sleeping 15m")
            time.sleep(900)
    else:
        run(pages=args.pages, categories=cats, enrich=not args.no_enrich)
