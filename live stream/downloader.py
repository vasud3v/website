"""Concurrent HLS downloader: playlist -> segments -> AES decrypt -> single file.

Pipeline per video:
  1. resolve the video page (scrapling, chrome-impersonated) -> signed m3u8 URL
  2. fetch the playlist (plain HTTP) -> segment/key URLs with fresh tokens
  3. download segments concurrently (ThreadPoolExecutor), AES-128-CBC decrypt
  4. write decrypted .ts parts into a work dir (existing parts = resume)
  5. concatenate in order -> <title>.ts, optionally ffmpeg-remux -> .mp4

Token lifecycle: playlist tokens are minted at page render, segment/key tokens
are re-minted per playlist fetch. If segments start failing with 4xx, we
re-resolve the page and re-fetch the playlist; already-downloaded segment
files are kept, so a refresh only completes the missing tail.
"""

from __future__ import annotations

import concurrent.futures as cf
import shutil
import subprocess
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Callable, Optional

from config import (
    DEFAULT_OUT_DIR,
    FFMPEG,
    POLITE_DELAY,
    RETRY_BACKOFF,
    SEGMENT_RETRIES,
    TOKEN_REFRESH_ATTEMPTS,
    USER_AGENT,
    DEFAULT_WORKERS,
)
from hls import HlsPlaylist, decrypt_segment, parse_playlist, sequence_iv
from upstream import LiveStreamScraper, ResolvedStream, sanitize_filename

ProgressCb = Optional[Callable[[str], None]]


class DownloadError(RuntimeError):
    pass


class SegmentDownloader:
    def __init__(
        self,
        scraper: LiveStreamScraper,
        *,
        workers: int = DEFAULT_WORKERS,
        out_dir: Path | str = DEFAULT_OUT_DIR,
        remux: bool = True,
        keep_ts: bool = False,
        max_segments: Optional[int] = None,
        progress: ProgressCb = None,
    ):
        self.scraper = scraper
        self.workers = max(1, workers)
        self.out_dir = Path(out_dir)
        self.remux = remux
        self.keep_ts = keep_ts
        self.max_segments = max_segments
        self._progress = progress or (lambda _msg: None)

    # ── plain HTTP (no impersonation needed downstream of the page) ──

    @staticmethod
    def _http_get(url: str, timeout: int = 30) -> bytes:
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.read()

    def _fetch_playlist(self, m3u8_url: str) -> HlsPlaylist:
        last_exc: Exception | None = None
        for attempt in range(1, SEGMENT_RETRIES + 1):
            try:
                body = self._http_get(m3u8_url).decode("utf-8", "replace")
                if not body.lstrip().startswith("#EXTM3U"):
                    raise DownloadError(f"not an m3u8: {m3u8_url}")
                return parse_playlist(body, m3u8_url)
            except Exception as exc:
                last_exc = exc
                time.sleep(min(RETRY_BACKOFF ** attempt, 8))
        raise DownloadError(f"playlist fetch failed: {last_exc}")

    # ── main entry ───────────────────────────────────────────────────

    def download(self, video_id: str) -> Path:
        """Download one video end-to-end. Returns the final media file path."""
        resolved = self.scraper.resolve(video_id)
        return self.download_resolved(resolved)

    def download_resolved(self, resolved: ResolvedStream) -> Path:
        slug = sanitize_filename(f"{resolved.id} live stream")
        work_dir = self.out_dir / resolved.id
        work_dir.mkdir(parents=True, exist_ok=True)

        playlist = self._fetch_playlist(resolved.m3u8_url)
        self._progress(
            f"[{resolved.id}] playlist: {playlist.summary()} (from {resolved.m3u8_url.split('/')[2]})"
        )

        segments = playlist.segments
        if self.max_segments:
            segments = segments[: self.max_segments]

        key_cache: dict[str, bytes] = {}
        final_ts = work_dir / f"{slug}.ts"

        for refresh in range(TOKEN_REFRESH_ATTEMPTS):
            self._download_segments(playlist, segments, work_dir, key_cache)
            missing = [s for s in segments if not self._part_path(work_dir, s).exists()]
            if not missing:
                break
            # 4xx on fresh segments -> tokens expired: re-resolve page + playlist.
            self._progress(
                f"[{resolved.id}] {len(missing)} segments failed; "
                f"refreshing tokens ({refresh + 1}/{TOKEN_REFRESH_ATTEMPTS})"
            )
            self.scraper.stats.token_refreshes += 1
            fresh = self.scraper.resolve(resolved.id)
            playlist = self._fetch_playlist(fresh.m3u8_url)
            segments = playlist.segments
            if self.max_segments:
                segments = segments[: self.max_segments]
        else:
            raise DownloadError(f"[{resolved.id}] segments still failing after token refreshes")

        # concatenate in order
        self._progress(f"[{resolved.id}] concatenating {len(segments)} parts...")
        with open(final_ts, "wb") as out:
            for seg in segments:
                part = self._part_path(work_dir, seg)
                with open(part, "rb") as f:
                    shutil.copyfileobj(f, out, 1024 * 1024)
        self._progress(f"[{resolved.id}] wrote {final_ts.name} ({final_ts.stat().st_size / 1e6:.1f} MB)")

        final: Path = final_ts
        if self.remux:
            mp4 = self._remux(final_ts, work_dir / f"{slug}.mp4")
            if mp4 is not None:
                final = mp4
                if not self.keep_ts:
                    final_ts.unlink(missing_ok=True)
        if not self.keep_ts:
            for seg in segments:
                self._part_path(work_dir, seg).unlink(missing_ok=True)
        return final

    # ── segment loop ─────────────────────────────────────────────────

    def _part_path(self, work_dir: Path, seg) -> Path:
        return work_dir / f"seg_{seg.media_sequence:06d}.ts"

    def _download_segments(self, playlist: HlsPlaylist, segments, work_dir: Path, key_cache: dict) -> None:
        todo = [s for s in segments if not self._part_path(work_dir, s).exists()]
        done_count = len(segments) - len(todo)
        if done_count:
            self._progress(f"[seg] resuming: {done_count}/{len(segments)} already present")
        if not todo:
            return

        failures: list[str] = []

        def work(seg):
            if POLITE_DELAY > 0:
                time.sleep(POLITE_DELAY)
            part = self._part_path(work_dir, seg)
            last_exc: Exception | None = None
            for attempt in range(1, SEGMENT_RETRIES + 1):
                try:
                    raw = self._http_get(seg.url)
                    if seg.key is not None:
                        key = self._get_key(seg.key.uri, key_cache)
                        iv = seg.key.iv if seg.key.iv is not None else sequence_iv(seg.media_sequence)
                        raw = decrypt_segment(raw, key, iv)
                    tmp = part.with_suffix(".part")
                    tmp.write_bytes(raw)
                    tmp.replace(part)
                    return
                except urllib.error.HTTPError as exc:
                    last_exc = exc
                    if exc.code in (400, 403, 410):
                        # dead token - no point retrying this URL
                        break
                    time.sleep(min(RETRY_BACKOFF ** attempt, 8))
                except Exception as exc:  # network hiccup
                    last_exc = exc
                    time.sleep(min(RETRY_BACKOFF ** attempt, 8))
            failures.append(f"seg_{seg.media_sequence:06d}: {last_exc}")

        with cf.ThreadPoolExecutor(max_workers=self.workers) as pool:
            futures = {pool.submit(work, seg): seg for seg in todo}
            total = len(todo)
            for i, fut in enumerate(cf.as_completed(futures), 1):
                fut.result()
                if i % 25 == 0 or i == total:
                    self._progress(f"[seg] {done_count + i}/{len(segments)}")

        if failures:
            raise _TokenExpired(f"{len(failures)} segment failures, first: {failures[0]}")

    def _get_key(self, key_uri: str, key_cache: dict[str, bytes]) -> bytes:
        if key_uri not in key_cache:
            key = self._http_get(key_uri, timeout=15)
            if len(key) != 16:
                raise DownloadError(f"bad AES key length {len(key)} from {key_uri}")
            key_cache[key_uri] = key
        return key_cache[key_uri]

    # ── remux ────────────────────────────────────────────────────────

    def _remux(self, ts_path: Path, mp4_path: Path) -> Optional[Path]:
        if shutil.which(FFMPEG) is None and not Path(FFMPEG).exists():
            self._progress("[remux] ffmpeg not found, keeping .ts")
            return None
        cmd = [
            FFMPEG, "-y", "-loglevel", "error",
            "-i", str(ts_path),
            "-c", "copy",
            "-movflags", "+faststart",
            str(mp4_path),
        ]
        try:
            subprocess.run(cmd, check=True, capture_output=True)
            self._progress(f"[remux] {mp4_path.name} ({mp4_path.stat().st_size / 1e6:.1f} MB)")
            return mp4_path
        except subprocess.CalledProcessError as exc:
            self._progress(f"[remux] failed: {exc.stderr.decode(errors='replace')[:200]}")
            return None


class _TokenExpired(RuntimeError):
    """Internal signal: segment failures consistent with expired tokens."""
