# 91吃瓜网 实时监控 Live-Stream Scraper

Full scraper for the `h4gaz3.jpzydpzm.cc/category/sstp/live/` candid feed:
scrapes the live tab, resolves each video's signed HLS manifest, downloads +
AES-decrypts the segments concurrently, and produces a playable file.

## How the upstream works (verified 2026-11-26)

```
/category/sstp/live/                  server-rendered list, 20 cards
  └─ a.realtime-card[href=/category/sstp/video/{id}/]
       title  -> aria-label
       thumb  -> obfuscated data-* attr -> pic.biacea.cn
/category/sstp/video/{id}/            server-rendered player page
  └─ div.dplayer[data-config='{JSON}']
       video.url -> https://op.micgqv.cn/videos5/{md5}/{md5}.m3u8?auth_key=…
                    (auth_key enforced: 400 without it)
       live:true, loop:true  -> fake-live VOD loop (NOT a real live stream)
  └─ playlist: 1× AES-128 key (crypt.key, 16B) + ~700 absolute-URL segments
       segments + key on as/qw.{mkimfs,ucjosl}.cn, tokens re-minted per
       playlist fetch
```

Key consequences baked into this scraper:
- **No JS needed** — everything is in the HTML.
- **Tokens are per-render** — resolution happens at request time; the
  downloader re-resolves + re-fetches the playlist when segments 40x.
- **All "live" entries are VOD loops** (`#EXT-X-ENDLIST` present, no growth
  on re-fetch) — the downloader treats them as VOD and downloads fully.
- Only the *page* fetch needs chrome impersonation (scrapling); playlist,
  key, and segments work with plain urllib (verified), so segment downloads
  run fully concurrent.

## Files

| File | Purpose |
|---|---|
| `config.py` | URLs, UA, timeouts, worker/retry defaults (env-overridable) |
| `upstream.py` | scrapling-based site client: live-tab + video-page parsing |
| `hls.py` | m3u8 parsing, AES-128-CBC segment decryption (PKCS7 per segment) |
| `downloader.py` | concurrent download, token-refresh loop, resume, concat, ffmpeg remux |
| `cli.py` | CLI: `list` / `resolve` / `info` / `download` / `download-all` |

## Usage

```bash
cd "live stream"

python cli.py list                       # 20 live-tab entries
python cli.py list --json                # machine-readable
python cli.py resolve 19897              # signed m3u8 + poster
python cli.py info 19897                 # segments / duration / encryption
python cli.py download 19897 --remux     # full download -> downloads/19897/*.mp4
python cli.py download 19897 --max-segments 5 --keep-ts   # smoke test
python cli.py download-all --limit 3     # first 3 of the live tab
```

Useful flags: `--workers N` (default 6), `--out DIR`, `--base URL`
(mirror rotation: try `https://box.jpzydpzm.cc` if the default host dies),
`--keep-ts` (keep decrypted segment parts for resume/inspection).

Resume: partial downloads keep `seg_XXXXXX.ts` parts in
`downloads/{id}/`; re-running the same command skips finished parts.

Env overrides: `CHUGLII_BASE` (mirror), `FFMPEG` (binary path).

## Dependencies

```
scrapling        # page fetches with chrome TLS impersonation
cryptography     # AES-128-CBC segment decryption
ffmpeg           # optional, for --remux (.ts -> .mp4)
```

## Notes

- The upstream is a mirror network; if `h4gaz3.jpzydpzm.cc` starts failing,
  `--base https://box.jpzydpzm.cc` usually works (same app, same paths).
- Titles/`aria-label`s are the only list metadata; durations only exist
  inside the playlist.
- Be polite: the default worker count is deliberately modest; raise
  `POLITE_DELAY` in `config.py` if pulling the whole tab repeatedly.
