#!/usr/bin/env python3
"""91吃瓜网 实时监控 live-stream scraper — CLI.

Commands:
  list                        scrape the live tab (20 streams)
  resolve ID [ID...]          resolve video page(s) -> signed m3u8 URL
  info ID                     playlist stats (segments, duration, encryption)
  download ID [ID...]         download + decrypt + concat (+ ffmpeg remux)
  download-all [--limit N]    download the whole live tab

Examples:
  python cli.py list
  python cli.py resolve 19897
  python cli.py info 19897
  python cli.py download 19897 --workers 8 --remux
  python cli.py download-all --limit 3 --max-segments 50
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

from config import DEFAULT_OUT_DIR, DEFAULT_WORKERS
from downloader import DownloadError, SegmentDownloader
from upstream import LiveStreamScraper, UpstreamError, sanitize_filename


def cmd_list(args, scraper: LiveStreamScraper) -> int:
    streams = scraper.list_live()
    if args.json:
        print(json.dumps([s.__dict__ for s in streams], ensure_ascii=False, indent=2))
        return 0
    print(f"Live tab: {len(streams)} streams\n")
    for s in streams:
        thumb = "yes" if s.thumbnail_url else "no"
        print(f"  [{s.id:>6}] {s.title}   (thumb: {thumb})")
    return 0


def cmd_resolve(args, scraper: LiveStreamScraper) -> int:
    for vid in args.ids:
        try:
            r = scraper.resolve(vid)
        except UpstreamError as exc:
            print(f"[{vid}] resolve FAILED: {exc}", file=sys.stderr)
            return 1
        if args.json:
            print(json.dumps(r.__dict__, ensure_ascii=False, indent=2))
        else:
            print(f"[{r.id}] live={r.live} status={r.video_status}")
            print(f"  m3u8:   {r.m3u8_url}")
            print(f"  poster: {r.poster_url}")
    return 0


def cmd_info(args, scraper: LiveStreamScraper, fetcher) -> int:
    for vid in args.ids:
        try:
            r = scraper.resolve(vid)
            pl = fetcher._fetch_playlist(r.m3u8_url)
        except (UpstreamError, DownloadError) as exc:
            print(f"[{vid}] info FAILED: {exc}", file=sys.stderr)
            return 1
        print(f"[{vid}] {pl.summary()}")
        print(f"  playlist: {r.m3u8_url}")
        seg = pl.segments[0] if pl.segments else None
        if seg:
            print(f"  segment host: {seg.url.split('/')[2]}")
            print(f"  encryption:   {'AES-128 (' + seg.key.uri + ')' if seg.key else 'none'}")
    return 0


def cmd_download(args, scraper: LiveStreamScraper) -> int:
    dl = SegmentDownloader(
        scraper,
        workers=args.workers,
        out_dir=args.out,
        remux=args.remux,
        keep_ts=args.keep_ts,
        max_segments=args.max_segments,
        progress=lambda m: print(m, flush=True),
    )
    failures = 0
    for vid in args.ids:
        try:
            t0 = time.time()
            final = dl.download(vid)
            dt = time.time() - t0
            print(f"[{vid}] DONE in {dt:.0f}s -> {final}")
        except (UpstreamError, DownloadError) as exc:
            print(f"[{vid}] download FAILED: {exc}", file=sys.stderr)
            failures += 1
    return 1 if failures else 0


def cmd_download_all(args, scraper: LiveStreamScraper) -> int:
    streams = scraper.list_live()
    if args.limit:
        streams = streams[: args.limit]
    print(f"Downloading {len(streams)} stream(s)...")
    ids = [s.id for s in streams]
    ns = argparse.Namespace(
        ids=ids, workers=args.workers, out=args.out, remux=args.remux,
        keep_ts=args.keep_ts, max_segments=args.max_segments,
    )
    return cmd_download(ns, scraper)


def main() -> int:
    # Windows consoles default to cp1252; titles are Chinese.
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except AttributeError:
            pass
    p = argparse.ArgumentParser(description="91吃瓜网 live-stream scraper")
    p.add_argument("--base", default=None, help="override upstream base URL (mirror rotation)")
    p.add_argument("--out", default=DEFAULT_OUT_DIR, help=f"output dir (default: {DEFAULT_OUT_DIR})")
    sub = p.add_subparsers(dest="cmd", required=True)

    sp = sub.add_parser("list", help="scrape the live tab")
    sp.add_argument("--json", action="store_true")

    sp = sub.add_parser("resolve", help="resolve video page(s) to m3u8")
    sp.add_argument("ids", nargs="+")
    sp.add_argument("--json", action="store_true")

    sp = sub.add_parser("info", help="playlist stats for video(s)")
    sp.add_argument("ids", nargs="+")

    sp = sub.add_parser("download", help="download + decrypt + concat")
    sp.add_argument("ids", nargs="+")
    sp.add_argument("--workers", type=int, default=DEFAULT_WORKERS)
    sp.add_argument("--max-segments", type=int, default=None, help="cap segments (testing)")
    sp.add_argument("--remux", action="store_true", help="ffmpeg remux .ts -> .mp4")
    sp.add_argument("--keep-ts", action="store_true", help="keep intermediate .ts + parts")

    sp = sub.add_parser("download-all", help="download the whole live tab")
    sp.add_argument("--limit", type=int, default=None)
    sp.add_argument("--workers", type=int, default=DEFAULT_WORKERS)
    sp.add_argument("--max-segments", type=int, default=None)
    sp.add_argument("--remux", action="store_true")
    sp.add_argument("--keep-ts", action="store_true")

    args = p.parse_args()
    scraper = LiveStreamScraper(base_url=args.base) if args.base else LiveStreamScraper()
    # ensure output dir exists early
    Path(args.out).mkdir(parents=True, exist_ok=True)

    if args.cmd == "list":
        return cmd_list(args, scraper)
    if args.cmd == "resolve":
        return cmd_resolve(args, scraper)
    if args.cmd == "info":
        dl = SegmentDownloader(scraper, progress=lambda _m: None)
        return cmd_info(args, scraper, dl)
    if args.cmd == "download":
        return cmd_download(args, scraper)
    if args.cmd == "download-all":
        return cmd_download_all(args, scraper)
    return 2


if __name__ == "__main__":
    sys.exit(main())
