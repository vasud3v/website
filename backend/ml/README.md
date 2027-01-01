# Moment selection ML

This directory contains the offline tooling for the spotlight / highlight
moment ranker. Inference runs in pure Go inside `backend/processnode`; nothing
here is required at build time or runtime except the generated JSON model that
is embedded in the binary.

## Architecture

| Phase | Component | Location |
| --- | --- | --- |
| 1 | Per-second timeline, robust normalization, reaction-lag estimation, audio spectral features, variable action-envelope durations, temporal NMS + same-reason diversity | `backend/processnode/highlights.go`, `moment_features.go` |
| 1 | Shared 16-feature vector + candidate persistence (`public.moment_candidates`) | `moment_features.go`, `moment_candidates.go`, migration `044` |
| 2 | Offline supervised ranker trainer (`clips.feature_json` + views/likes + `clip_feedback` completion) | `train_ranker.py` |
| 2 | Pure-Go logistic-loss GBDT evaluator with embedded bootstrap model + `MOMENT_RANKER_MODEL` override | `ranker.go`, `moment_ranker_default.json` |
| 2 | Watch-time feedback API + player instrumentation | `frontend/artifacts/api-server/src/routes/clip-discovery.ts`, `ClipPlayerModal.tsx` |
| 3 | Conservative UCB/fatigue spotlight rotation (grace period, no feedback = no bandit replacement) | `spotlight_bandit.go` |
| 3 | Optional multimodal embedding worker (ONNX CLIP/CLAP/YAMNet or ffmpeg descriptors) | `embed_worker.py`, migration `045` |

## Feature contract

Both Python training and Go inference use the same ordered feature names
(`momentFeatureNames` / `FEATURES`):

```
motion, audio, audio_flux, tips, chat, viewer, tipper_breadth, goal_hit,
combo, quality, onset, duration_ratio, time_ratio, tip_per_tipper,
motion_accel, signal_abs
```

All values are clamped to roughly `[0, 1]`. Models list their own feature order
in JSON and Go looks features up by name, so reordering is safe.

The final candidate score blends the learned probability with the
deterministic heuristic: `0.85 * model_probability + 0.15 * heuristic`. If the
model is missing or invalid, the heuristic is used with `model_version =
"heuristic"`.

## Training

Bootstrap (no database needed, deterministic):

```bash
python backend/ml/train_ranker.py --bootstrap --out backend/processnode/moment_ranker_default.json
```

Live data (numpy + stdlib only):

```bash
SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... \
  python backend/ml/train_ranker.py --out backend/processnode/moment_ranker_default.json
```

The live trainer pulls `clips` rows that have `feature_json`, joins
`clip_feedback` completion and `view_count` / `like_count`, builds a blended
label:

- watch-through completion: `0.55`
- like rate: `0.25`
- exposure-normalized views: `0.20`

It prints grouped holdout metrics (`ndcg_at_3`, `precision_at_1`, `mae`) and
writes the model JSON. To roll out a trained model without rebuilding, point
`MOMENT_RANKER_MODEL` at a JSON file; a broken override falls back to the
embedded model.

## Feedback loop

`POST /api/clips/:id/feedback` accepts:

```json
{
  "event_type": "watch",
  "watched_ms": 7000,
  "duration_ms": 15000,
  "completion_pct": 0.467,
  "placement": "modal"
}
```

The endpoint validates/clamps values, hashes the viewer with the same daily
salted key as clip views, and inserts into service-role-only `clip_feedback`.
If migration 044 is not applied it returns `202 {"recorded": false}` so clients
stay quiet. `ClipPlayerModal.tsx` accumulates contiguous watch time (ignoring
seeks, handling loops) and flushes once on close/unmount via `sendBeacon` /
`keepalive` fetch.

## Spotlight bandit (Phase 3)

`spotlightBanditDecision` only runs after the deterministic replacement rule
declines. It is conservative:

- no feedback at all → never replaces the incumbent;
- locked highlights are never auto-replaced;
- ≥5 watch events with low completion / like rate add a capped fatigue penalty;
- a small UCB exploration bonus shrinks as feedback accumulates;
- new spotlights receive a 48h grace period (reduced exploration bonus).

Aggregate per-performer stats come from the `get_performer_clip_stats` RPC.

## Optional embedding worker (Phase 3)

`embed_worker.py` extracts visual/audio embeddings per clip using ffmpeg and
numpy. If ONNX Runtime and model files are configured it runs real models:

```bash
pip install onnxruntime
export EMBED_CLIP_ONNX=/models/clip_image.onnx
export EMBED_AUDIO_ONNX=/models/clap_audio.onnx
# optional labels:
export EMBED_CLIP_MODEL=clip-vit-b32
export EMBED_AUDIO_MODEL=clap-htsat
```

Visual ONNX models are fed `[1, 3, H, W]` normalized frames; audio models are
fed `[1, N]` mono 16 kHz float32 waveforms. Without them the worker falls back
to deterministic 32-dim descriptor embeddings (colour/luma/quadrant stats for
video, log band energies/spectral shape/onset stats for audio).

Usage:

```bash
# one file/URL
python backend/ml/embed_worker.py --clip /path/clip.mp4 --out embeddings.jsonl

# ready clips from Supabase, optionally uploading to moment_embeddings
SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... \
  python backend/ml/embed_worker.py --from-db --limit 20 --upload --out embeddings.jsonl
```

Uploads require migration `045-moment-embeddings.sql`; if the table is missing
the worker logs and skips rather than failing the run. The embedding worker is
offline/optional and is not part of the Go build or the critical clip path.

## Deployment checklist

1. Apply migrations `044-moment-ranker-and-feedback.sql` and
   `045-moment-embeddings.sql`.
2. Build/test backend (`go build ./...`, `go test ./...`) and frontend
   (`pnpm run typecheck`, relevant vitest suites).
3. Deploy API + frontend; the embedded bootstrap ranker works immediately.
4. Let clips accumulate `clip_feedback`; retrain periodically with live data and
   roll out via `MOMENT_RANKER_MODEL` or a rebuilt embedded JSON.
5. Optionally schedule `embed_worker.py --from-db --upload` once ONNX models are
   provisioned.
