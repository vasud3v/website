# Chuglii Scraper System — knowledge snapshot (2026-12-22, ~17:40Z)

## What it is
Python ingestion fleet in `backend/scraper/` run by GitHub Actions ("Chuglii All-In-One
Auto Scraper Fleet", `.github/workflows/scrapers-auto-sync.yml`), invoked as a
`workflow_call` job inside the umbrella **Chuglii Fleet** workflow (`fleet.yml`). It runs
a 280-minute self-chaining daemon session (`--session-minutes 280` inside a 325-min job
timeout) that loops sync cycles over all feeds, commits checkpoints, and dispatches the
next session (duplicate-queued guard + `SCRAPER_ENABLED` kill switch in the `guard` job).

## Feeds (FEED_ROTATION in unified_scraper.py, rotated every cycle)
| feed | source → table |
|---|---|
| viral-mms | MMSVibeX → `scraper.videos` |
| viral-mms-sites | multi-site viral → per-site tables |
| supjav | SupJav → `scraper.japanese_videos` |
| myanmar | Buu Mal → `scraper.myanmar_videos` |
| samusar | Samusar → `scraper.samusar_videos` (7,687 ingested, checkpoint pg 339/2054 @ 15:56 today) |
| onlyfans | multi-site aggregator → `scraper.onlyfans_videos` (+ per-source tables) |
| voyeurhouse | 5 sites → isolated per-site tables (pg 569/568 reallifecam.to, 685/802 voyeur-house.org blocked since 12-11) |
| chinese | uxj838238 (95da network) → `scraper.chinese_videos`, 37 zones, JAV/livestream excluded, CJK + gtx-translated `title_en` |
| fangsung | fangsung.com → `scraper.fangsung_videos` |
| studios | madouer.cc → `scraper.studios_videos` |
| tanhua911 | → `scraper.tanhua911_videos` |

## Key modules
- `unified_scraper.py` (2k lines) — daemon, budgeting, one `run_*_sync` per feed.
- `budget.py` — fair-share slices: each feed gets `remaining/feeds_left` (min 240s
  `SCRAPER_FEED_MIN_SECONDS`); unused time returns to the pool; deadline checked before
  every page. Born from the 2026-11-27 incident where one feed ate the whole session and
  killed the chain.
- `deep_backfill.py` — archive-backlog grinder, auto-armed when backlog ≥200 pages,
  capped at `SCRAPER_DEEP_SESSION_FRACTION` (0.25) of the session. DB flag currently
  **active** for targets `chinese, fangsung, studios, tanhua911` (set 2026-12-16).
- `net.py` (1.2k lines) — fetch layer: `Page` model, per-host throttle, disk cache,
  Cloudflare/WAF challenge solving (Scrapling stealth → validated proxy → remember
  egress-blocked), persistent CF cookie sessions, proxy pool harvested + restored across
  sessions (241 proxies restored in the last run), origin-error vs blocked vs dead
  semantics (`UNAVAILABLE` ≠ `None` ≠ `stream_dead`).
- `db.py` (1k lines) — Supabase writes go through **RPC bridges** (tables are NOT exposed
  via direct REST; `/rest/v1/scraper.videos` 404s by design). Checkpoint RPC:
  `scraper_get_checkpoint(p_key)` / `scraper_set_checkpoint`.
- `scrapling/` — vendored stealth scraping engine.
- `live_worker.py` — separate live-stream catalogue sync: quality probe + frame capture
  into per-video quality/frame columns.
- `thumbnails.py` — optional sprite storyboards, disabled by default, never in daemon.

## Failure semantics (do not "fix" these into failures)
- Origin error page (HTTP 200 w/ error body): retry once, unusable, never cached, never
  end-of-listing.
- Challenge/WAF: stealth solve → proxy → mark egress-blocked.
- `ListingUnavailable`: keep cursor, report degraded feed.
- `dead`: written to `scraper.known_post_ids status='dead'`, never re-probed.
- `onlyfans/sweep_ids.py` circuit breaker: ≥95% dead in first 40 verdicts ⇒ stop, hold
  cursor (outage ≠ catalogue end). Repair tool: `scraper/tools/onlyfans_ledger_repair.py`
  (+ `migrations/20261128_known_ids_repair.sql`).

## Live status checked 2026-12-22
- Fleet run **#21 (51101699957, manual-redeploy-e508e40)** in progress since 15:53Z —
  scraper job running, 10 recorder nodes (node-1..10), 2 processors (node-6a/6b), plus a
  self-hosted Supabase job. ~1h47m elapsed at check time.
- Run #21 is actively writing: samusar checkpoint bumped 15:56Z, voyeurhouse 16:07Z.
- Previous 19 fleet runs today were **cancelled** by the redeploy churn (operator
  redeploying repeatedly: watchman, gofile/uploadg/mewpocket fixes). The last full
  completed scraper session visible is older; the cancelled ones ran fine until killed
  (myanmar +20 videos, onlyfans 1.0 min cycle, voyeurhouse 7.2 min with one blocked
  source `hotscopesreallifecam`, chinese 2.2 min, fangsung 6.9 min).
- Checkpoint evidence of health: supjav last_sync 2026-12-21, 57,626 total ingested;
  myanmar 26,314 ingested (pg 1377/3690).
- Processor context (from Agent Drive STALL_2026-12-18 note): thumbnail-fail job loss
  fixed in `processnode/worker.go` (commit 66455e0), journal-fanout publish avoids
  re-downloading masters; Uploadg daily download cap remains the master-tier bottleneck.

## Ops notes
- Kill switch: repo variable `SCRAPER_ENABLED=false` skips the fleet.
- Proxy envs: `SCRAPER_PROXY_FALLBACK=1`, optional `SCRAPER_PROXY_URL` secret,
  `SCRAPER_ENRICH_WORKERS=8`.
- Self-chaining: job dispatches its own successor; the duplicate-queued guard prevents
  double-chaining; wall-clock step timeout protects the handoff steps (checkpoint commit
  + dispatch) from the hard job kill.
- Tests: `python -m pytest tests -q` (test_budget, test_deadline_crawl, test_net
  origin-error cases, test_sweep_ids circuit breaker).
