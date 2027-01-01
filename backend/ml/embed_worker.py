#!/usr/bin/env python3
"""Optional Phase 3 multimodal moment embedding worker.

This worker is intentionally optional and has no influence on the Go build or
the core moment ranker. It produces compact visual/audio embeddings for clip
segments so a future model can use richer multimodal features:

  * With ONNX Runtime + model paths configured (EMBED_CLIP_ONNX,
    EMBED_AUDIO_ONNX), it runs real CLIP-style image frames and CLAP/YAMNet-style
    audio waveform embeddings.
  * Without those dependencies (the default), it falls back to deterministic
    ffmpeg + numpy descriptors: per-frame colour/luma/saturation/quadrant
    statistics for video and log band energies / spectral shape / onset
    statistics for audio. These still cluster similar moments and are useful
    for offline analysis.

Inputs
------
  # One local file or URL
  python embed_worker.py --clip /path/to/clip.mp4 --out embeddings.jsonl

  # Ready clips from Supabase (uses SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY)
  SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... \
      python embed_worker.py --from-db --limit 20 --upload --out embeddings.jsonl

Uploading writes to public.moment_embeddings (migration 045). If the table is
absent the worker logs a warning and keeps going, so it is safe to schedule
before the migration is applied.

Requires: Python 3.9+, numpy, ffmpeg on PATH (or FFMPEG_PATH). ONNX Runtime is
optional: pip install onnxruntime.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time
import urllib.parse
import urllib.request
from typing import Any, Dict, List, Optional, Sequence, Tuple

import numpy as np

DEFAULT_MODEL_VERSION = "descriptor-v1"
FALLBACK_DIM = 32


def log(msg: str) -> None:
    print(f"[embed_worker] {msg}", file=sys.stderr, flush=True)


def ffmpeg_bin() -> str:
    return os.environ.get("FFMPEG_PATH", "ffmpeg")


def run_ffmpeg(args: Sequence[str], timeout: int = 120) -> bytes:
    cmd = [ffmpeg_bin(), "-hide_banner", "-loglevel", "error", *args]
    try:
        proc = subprocess.run(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=timeout,
            check=False,
        )
    except FileNotFoundError as exc:
        raise RuntimeError("ffmpeg not found on PATH (set FFMPEG_PATH)") from exc
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError(f"ffmpeg timed out after {timeout}s") from exc
    if proc.returncode != 0:
        tail = proc.stderr.decode("utf-8", errors="replace").strip().splitlines()[-3:]
        raise RuntimeError(f"ffmpeg exited {proc.returncode}: {' | '.join(tail)}")
    return proc.stdout


def l2_normalize(vec: np.ndarray) -> List[float]:
    v = np.asarray(vec, dtype=np.float32).reshape(-1)
    v = np.nan_to_num(v, nan=0.0, posinf=0.0, neginf=0.0)
    norm = float(np.linalg.norm(v))
    if norm > 1e-8:
        v = v / norm
    return [round(float(x), 6) for x in v]


def extract_video_frames(
    source: str,
    start_sec: float,
    duration_sec: float,
    size: int = 64,
    height: int = 36,
    max_frames: int = 8,
) -> np.ndarray:
    """Decode up to max_frames RGB frames at ~1 fps as float32 [N,H,W,3]."""
    args = [
        "-ss", f"{max(0.0, start_sec):.2f}",
        "-t", f"{max(0.5, duration_sec):.2f}",
        "-i", source,
        "-vf", f"fps=1,scale={size}:{height}",
        "-frames:v", str(max_frames),
        "-f", "rawvideo",
        "-pix_fmt", "rgb24",
        "-",
    ]
    raw = run_ffmpeg(args)
    frame_bytes = size * height * 3
    count = len(raw) // frame_bytes
    if count <= 0:
        return np.zeros((0, height, size, 3), dtype=np.float32)
    arr = np.frombuffer(raw[: count * frame_bytes], dtype=np.uint8)
    arr = arr.reshape(count, height, size, 3).astype(np.float32) / 255.0
    return arr


def extract_audio_pcm(
    source: str,
    start_sec: float,
    duration_sec: float,
    sample_rate: int = 16000,
) -> np.ndarray:
    args = [
        "-ss", f"{max(0.0, start_sec):.2f}",
        "-t", f"{max(0.5, duration_sec):.2f}",
        "-i", source,
        "-vn",
        "-ac", "1",
        "-ar", str(sample_rate),
        "-f", "s16le",
        "-",
    ]
    raw = run_ffmpeg(args)
    if len(raw) < 2:
        return np.zeros(0, dtype=np.float32)
    return np.frombuffer(raw[: len(raw) // 2 * 2], dtype=np.int16).astype(np.float32) / 32768.0


def visual_descriptor(frames: np.ndarray) -> np.ndarray:
    """32-dim visual descriptor (mean+std across frames of 16 per-frame stats)."""
    if frames.size == 0:
        return np.zeros(FALLBACK_DIM, dtype=np.float32)
    n, h, w, _ = frames.shape
    luma = frames[..., 0] * 0.299 + frames[..., 1] * 0.587 + frames[..., 2] * 0.114
    stats = np.zeros((n, 16), dtype=np.float32)
    prev_luma: Optional[np.ndarray] = None
    for i in range(n):
        rgb = frames[i]
        y = luma[i]
        r, g, b = rgb[..., 0], rgb[..., 1], rgb[..., 2]
        maxc = rgb.max(axis=-1)
        minc = rgb.min(axis=-1)
        sat = np.where(maxc > 1e-4, (maxc - minc) / np.maximum(maxc, 1e-4), 0.0)
        diff = 0.0 if prev_luma is None else float(np.abs(y - prev_luma).mean())
        prev_luma = y
        hh, hw = max(1, h // 2), max(1, w // 2)
        quads = [
            y[:hh, :hw].mean(),
            y[:hh, hw:].mean(),
            y[hh:, :hw].mean(),
            y[hh:, hw:].mean(),
        ]
        stats[i] = [
            r.mean(), g.mean(), b.mean(),
            r.std(), g.std(), b.std(),
            y.mean(), y.std(),
            diff,
            sat.mean(),
            (r - g).mean(), (b - g).mean(),
            quads[0], quads[1], quads[2], quads[3],
        ]
    vec = np.concatenate([stats.mean(axis=0), stats.std(axis=0)])
    return np.asarray(vec, dtype=np.float32)


def audio_descriptor(samples: np.ndarray, sample_rate: int = 16000) -> np.ndarray:
    """32-dim audio descriptor from waveform shape and spectral statistics."""
    if samples.size < 64:
        return np.zeros(FALLBACK_DIM, dtype=np.float32)
    x = samples.astype(np.float32)
    x = x - float(x.mean())
    rms = float(np.sqrt(np.mean(x * x)))
    peak = float(np.max(np.abs(x)))
    zcr = float(np.mean(np.abs(np.diff(np.signbit(x).astype(np.float32)))))
    win = 512
    hop = 256
    if x.size < win:
        x = np.pad(x, (0, win - x.size))
    frames = []
    for start in range(0, x.size - win + 1, hop):
        frames.append(x[start : start + win] * np.hanning(win).astype(np.float32))
    if not frames:
        frames = [x[:win]]
    spec = np.abs(np.fft.rfft(np.stack(frames), axis=1)).astype(np.float32)
    power = spec * spec + 1e-10
    freqs = np.linspace(0.0, sample_rate / 2.0, spec.shape[1], dtype=np.float32)
    # 8 log-spaced band energies across the spectrum.
    band_edges = np.geomspace(40.0, sample_rate / 2.0, 9)
    bands = np.zeros((spec.shape[0], 8), dtype=np.float32)
    for i in range(8):
        mask = (freqs >= band_edges[i]) & (freqs < band_edges[i + 1])
        if mask.any():
            bands[:, i] = np.log1p(power[:, mask].mean(axis=1))
    band_mean = bands.mean(axis=0)
    band_std = bands.std(axis=0)
    p_sum = power.sum(axis=1) + 1e-10
    centroid = (power * freqs[None, :]).sum(axis=1) / p_sum
    bandwidth = np.sqrt((power * (freqs[None, :] - centroid[:, None]) ** 2).sum(axis=1) / p_sum)
    cum = np.cumsum(power, axis=1)
    rolloff_idx = np.argmax(cum >= 0.85 * cum[:, -1:], axis=1)
    rolloff = rolloff_idx.astype(np.float32) / max(1, spec.shape[1] - 1)
    p_norm = power / p_sum[:, None]
    entropy = -(p_norm * np.log(p_norm + 1e-10)).sum(axis=1) / np.log(max(2, spec.shape[1]))
    flatness = np.exp(np.log(power).mean(axis=1)) / (power.mean(axis=1) + 1e-10)
    frame_energy = np.sqrt((np.stack(frames) ** 2).mean(axis=1) + 1e-10)
    flux = np.abs(np.diff(spec, axis=0)).mean(axis=1) if spec.shape[0] > 1 else np.zeros(1)
    vec = np.concatenate([
        np.array([
            rms, peak, zcr,
            float(frame_energy.mean()), float(frame_energy.std()), float(frame_energy.max()),
            float(centroid.mean()) / (sample_rate / 2.0),
            float(centroid.std()) / (sample_rate / 2.0),
            float(bandwidth.mean()) / (sample_rate / 2.0),
            float(bandwidth.std()) / (sample_rate / 2.0),
            float(rolloff.mean()), float(rolloff.std()),
            float(entropy.mean()), float(entropy.std()),
            float(np.log1p(flatness.mean())), float(flux.mean()),
        ], dtype=np.float32),
        band_mean,
        band_std,
    ])
    if vec.size < FALLBACK_DIM:
        vec = np.pad(vec, (0, FALLBACK_DIM - vec.size))
    return np.asarray(vec[:FALLBACK_DIM], dtype=np.float32)


class OnnxEmbedder:
    """Thin optional ONNX Runtime wrapper; silently disabled when unavailable."""

    def __init__(self) -> None:
        self.visual = None
        self.audio = None
        self._ort = None
        self.visual_model = ""
        self.audio_model = ""
        try:
            import onnxruntime as ort  # type: ignore
            self._ort = ort
        except Exception as exc:  # pragma: no cover - optional dependency
            log(f"onnxruntime unavailable, using ffmpeg descriptors ({exc})")
            return
        visual_path = os.environ.get("EMBED_CLIP_ONNX", "").strip()
        audio_path = os.environ.get("EMBED_AUDIO_ONNX", "").strip()
        if visual_path and os.path.exists(visual_path):
            try:
                self.visual = self._ort.InferenceSession(
                    visual_path, providers=["CPUExecutionProvider"]
                )
                self.visual_model = os.environ.get("EMBED_CLIP_MODEL", "clip-onnx")
            except Exception as exc:  # pragma: no cover
                log(f"failed to load visual ONNX model: {exc}")
        if audio_path and os.path.exists(audio_path):
            try:
                self.audio = self._ort.InferenceSession(
                    audio_path, providers=["CPUExecutionProvider"]
                )
                self.audio_model = os.environ.get("EMBED_AUDIO_MODEL", "audio-onnx")
            except Exception as exc:  # pragma: no cover
                log(f"failed to load audio ONNX model: {exc}")

    @property
    def enabled_visual(self) -> bool:
        return self.visual is not None

    @property
    def enabled_audio(self) -> bool:
        return self.audio is not None

    def clip_image_embedding(self, frames: np.ndarray) -> Optional[np.ndarray]:
        if self.visual is None or frames.size == 0:
            return None
        try:
            inp = self.visual.get_inputs()[0]
            arr = frames[:1]
            # Resize with nearest repeat to the model's spatial size (usually 224).
            target = 224
            shape = inp.shape
            if len(shape) == 4 and isinstance(shape[2], int) and isinstance(shape[3], int):
                th, tw = shape[2], shape[3]
            else:
                th, tw = target, target
            h, w = arr.shape[1], arr.shape[2]
            ys = np.clip((np.arange(th) * h / max(1, th)).astype(int), 0, h - 1)
            xs = np.clip((np.arange(tw) * w / max(1, tw)).astype(int), 0, w - 1)
            resized = arr[:, ys][:, :, xs]  # [1,th,tw,3]
            mean = np.array([0.48145466, 0.4578275, 0.40821073], dtype=np.float32)
            std = np.array([0.26862954, 0.26130258, 0.27577711], dtype=np.float32)
            pixel = ((resized - mean) / std).transpose(0, 3, 1, 2).astype(np.float32)
            out = self.visual.run(None, {inp.name: pixel})
            return np.asarray(out[0], dtype=np.float32).reshape(-1)
        except Exception as exc:  # pragma: no cover
            log(f"visual ONNX inference failed: {exc}")
            return None

    def audio_embedding(self, samples: np.ndarray) -> Optional[np.ndarray]:
        if self.audio is None or samples.size < 64:
            return None
        try:
            inp = self.audio.get_inputs()[0]
            x = samples.astype(np.float32).reshape(1, -1)
            out = self.audio.run(None, {inp.name: x})
            return np.asarray(out[0], dtype=np.float32).reshape(-1)
        except Exception as exc:  # pragma: no cover
            log(f"audio ONNX inference failed: {exc}")
            return None


def embed_source(
    source: str,
    start_sec: float,
    duration_sec: float,
    embedder: OnnxEmbedder,
    include_audio: bool = True,
) -> Dict[str, Any]:
    if embedder.enabled_visual:
        frames = extract_video_frames(source, start_sec, duration_sec, size=224, height=224, max_frames=2)
    else:
        frames = extract_video_frames(source, start_sec, duration_sec, size=64, height=36, max_frames=8)
    samples = extract_audio_pcm(source, start_sec, duration_sec) if include_audio else np.zeros(0, dtype=np.float32)

    visual_onnx = embedder.clip_image_embedding(frames) if embedder.enabled_visual else None
    audio_onnx = embedder.audio_embedding(samples) if (embedder.enabled_audio and include_audio) else None
    used_fallback = False
    if visual_onnx is None:
        visual = visual_descriptor(frames)
        visual_model = "visual-" + DEFAULT_MODEL_VERSION
        used_fallback = True
    else:
        visual = visual_onnx
        visual_model = embedder.visual_model or "clip-onnx"
    if not include_audio:
        audio = np.zeros(FALLBACK_DIM, dtype=np.float32)
        audio_model = "audio-skipped"
    elif audio_onnx is None:
        audio = audio_descriptor(samples)
        audio_model = "audio-" + DEFAULT_MODEL_VERSION
        used_fallback = True
    else:
        audio = audio_onnx
        audio_model = embedder.audio_model or "audio-onnx"

    visual_list = l2_normalize(visual)
    audio_list = l2_normalize(audio)
    combined_list = l2_normalize(np.asarray(visual_list + audio_list, dtype=np.float32))
    model = f"{visual_model}+{audio_model}"
    return {
        "model_version": model,
        "video": visual_list,
        "audio": audio_list,
        "multimodal": combined_list,
        "fallback": used_fallback,
    }


def supabase_config() -> Optional[Tuple[str, str]]:
    url = os.environ.get("SUPABASE_URL", "").strip().rstrip("/")
    key = (
        os.environ.get("SUPABASE_SERVICE_ROLE_KEY", "").strip()
        or os.environ.get("SUPABASE_SERVICE_KEY", "").strip()
    )
    if not url or not key:
        return None
    return url, key


def supabase_get_rows(url: str, key: str, path: str) -> List[Dict[str, Any]]:
    req = urllib.request.Request(
        f"{url}/rest/v1/{path}",
        headers={
            "apikey": key,
            "Authorization": f"Bearer {key}",
            "Accept": "application/json",
            "User-Agent": "chuglii-ml/1.0",
        },
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    return data if isinstance(data, list) else []


def supabase_upload_embeddings(
    url: str,
    key: str,
    clip_id: str,
    recording_id: Optional[str],
    performer_key: str,
    result: Dict[str, Any],
) -> bool:
    now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    rows = []
    for modality in ("video", "audio", "multimodal"):
        vec = result[modality]
        rows.append({
            "clip_id": clip_id,
            "recording_id": recording_id,
            "performer_key": performer_key,
            "modality": modality,
            "model_version": result["model_version"],
            "dim": len(vec),
            "embedding": vec,
            "created_at": now,
            "updated_at": now,
        })
    payload = json.dumps(rows).encode("utf-8")
    req = urllib.request.Request(
        f"{url}/rest/v1/moment_embeddings?on_conflict=clip_id,model_version,modality",
        data=payload,
        method="POST",
        headers={
            "apikey": key,
            "Authorization": f"Bearer {key}",
            "Content-Type": "application/json",
            "Prefer": "resolution=merge-duplicates,return=minimal",
            "User-Agent": "chuglii-ml/1.0",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=30):
            return True
    except Exception as exc:
        log(f"embedding upload skipped for {clip_id}: {exc}")
        return False


def append_jsonl(path: Optional[str], record: Dict[str, Any]) -> None:
    if not path:
        return
    with open(path, "a", encoding="utf-8") as fh:
        fh.write(json.dumps(record, separators=(",", ":")) + "\n")


def clip_source_candidates(clip: Dict[str, Any]) -> List[str]:
    out: List[str] = []
    for raw in [clip.get("clip_url"), *(clip.get("clip_mirrors") or {}).values()]:
        if isinstance(raw, str) and raw.strip() and raw.strip() not in out:
            out.append(raw.strip())
    return out


def process_one(
    clip_id: str,
    recording_id: Optional[str],
    performer_key: str,
    sources: Sequence[str],
    start_sec: float,
    duration_sec: float,
    embedder: OnnxEmbedder,
    include_audio: bool = True,
) -> Optional[Dict[str, Any]]:
    last_err: Optional[Exception] = None
    for source in sources:
        try:
            return embed_source(source, start_sec, duration_sec, embedder, include_audio=include_audio)
        except Exception as exc:
            last_err = exc
    log(f"failed to embed clip {clip_id}: {last_err}")
    return None


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Optional multimodal clip embedding worker")
    parser.add_argument("--clip", help="Local video path or URL to embed")
    parser.add_argument("--start", type=float, default=0.0, help="Segment start seconds")
    parser.add_argument("--duration", type=float, default=15.0, help="Segment duration seconds")
    parser.add_argument("--from-db", action="store_true", help="Pull ready clips from Supabase")
    parser.add_argument("--limit", type=int, default=20, help="Max clips in --from-db mode")
    parser.add_argument("--performer", help="Optional performer filter in --from-db mode")
    parser.add_argument("--out", help="Append JSONL embedding records to this file")
    parser.add_argument("--upload", action="store_true", help="Upload to public.moment_embeddings")
    parser.add_argument("--skip-audio", action="store_true", help="Skip audio extraction")
    parser.add_argument(
        "--order",
        choices=["asc", "desc"],
        default="desc",
        help="Clip ordering for --from-db (default: newest first)",
    )
    parser.add_argument(
        "--skip-existing",
        action="store_true",
        help="In --from-db mode skip clips that already have uploaded embeddings",
    )
    args = parser.parse_args(argv)

    embedder = OnnxEmbedder()
    cfg = supabase_config()
    if args.upload and not cfg:
        log("--upload requested but SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are not set")

    exit_code = 0
    processed = 0
    uploaded = 0

    if args.from_db:
        if not cfg:
            log("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required for --from-db")
            return 2
        url, key = cfg
        params: Dict[str, str] = {
            "status": "eq.ready",
            "deleted_at": "is.null",
            "clip_url": "not.is.null",
            "select": "id,recording_id,performer_key,clip_url,clip_mirrors,start_sec,duration_sec,created_at",
            "order": f"created_at.{args.order}",
            "limit": str(max(1, min(args.limit, 200))),
        }
        if args.performer:
            params["performer_key"] = f"eq.{args.performer.strip().lower()}"
        try:
            clips = supabase_get_rows(url, key, "clips?" + urllib.parse.urlencode(params))
        except Exception as exc:
            log(f"failed to load clips: {exc}")
            return 1
        existing_ids = set()
        if args.skip_existing and clips:
            ids = [str(c.get("id") or "") for c in clips if c.get("id")]
            for i in range(0, len(ids), 50):
                chunk = ids[i : i + 50]
                try:
                    rows = supabase_get_rows(
                        url,
                        key,
                        "moment_embeddings?"
                        + urllib.parse.urlencode(
                            {
                                "select": "clip_id",
                                "clip_id": "in.(" + ",".join(chunk) + ")",
                                "limit": "500",
                            }
                        ),
                    )
                    existing_ids.update(str(r.get("clip_id") or "") for r in rows)
                except Exception as exc:
                    log(f"failed to load existing embeddings: {exc}")
                    break
        for clip in clips:
            clip_id = str(clip.get("id") or "")
            if not clip_id:
                continue
            if args.skip_existing and clip_id in existing_ids:
                continue
            result = process_one(
                clip_id=clip_id,
                recording_id=clip.get("recording_id"),
                performer_key=str(clip.get("performer_key") or ""),
                sources=clip_source_candidates(clip),
                start_sec=0.0,  # clip videos are already trimmed
                duration_sec=float(clip.get("duration_sec") or 15.0),
                embedder=embedder,
                include_audio=not args.skip_audio,
            )
            if not result:
                exit_code = 1
                continue
            processed += 1
            record = {
                "clip_id": clip_id,
                "recording_id": clip.get("recording_id"),
                "performer_key": clip.get("performer_key"),
                "source": "db",
                **result,
            }
            append_jsonl(args.out, record)
            if args.upload and cfg:
                if supabase_upload_embeddings(
                    cfg[0], cfg[1], clip_id, clip.get("recording_id"),
                    str(clip.get("performer_key") or ""), result,
                ):
                    uploaded += 1
    elif args.clip:
        result = process_one(
            clip_id="local",
            recording_id=None,
            performer_key="",
            sources=[args.clip],
            start_sec=args.start,
            duration_sec=args.duration,
            embedder=embedder,
            include_audio=not args.skip_audio,
        )
        if not result:
            return 1
        processed = 1
        append_jsonl(args.out, {"clip_id": "local", "source": args.clip, **result})
        if not args.out:
            print(json.dumps(result, indent=2))
    else:
        parser.print_help()
        return 2

    log(f"done: processed={processed} uploaded={uploaded}")
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
