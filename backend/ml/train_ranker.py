#!/usr/bin/env python3
"""Train the moment-selection gradient-boosted ranker.

The server side (backend/processnode/ranker.go) evaluates the JSON model this
script exports: a logistic-loss gradient-boosted tree ensemble over the
per-candidate feature vector extracted by processnode.

Modes
-----
  python train_ranker.py --bootstrap --out ../processnode/moment_ranker_default.json
      Train a deterministic bootstrap model from domain-informed synthetic
      labels. This keeps the Go ranker usable before real clip feedback exists.

  SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... python train_ranker.py \
      --out ../processnode/moment_ranker_default.json
      Train from live public.clips + public.clip_feedback rows (joined through
      clips.feature_json). Labels combine watch-through completion, like rate
      and exposure-normalized views, grouped by recording/performer for
      offline evaluation.

Only numpy + the Python standard library are required.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import random
import sys
import time
import urllib.parse
import urllib.request
from dataclasses import dataclass
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple

import numpy as np

FEATURES = [
    "motion",
    "audio",
    "audio_flux",
    "tips",
    "chat",
    "viewer",
    "tipper_breadth",
    "goal_hit",
    "combo",
    "quality",
    "onset",
    "duration_ratio",
    "time_ratio",
    "tip_per_tipper",
    "motion_accel",
    "signal_abs",
]

DEFAULT_MODEL = os.path.join(
    os.path.dirname(os.path.abspath(__file__)),
    "..",
    "processnode",
    "moment_ranker_default.json",
)


def sigmoid(z: np.ndarray | float) -> np.ndarray | float:
    z = np.clip(z, -30.0, 30.0)
    return 1.0 / (1.0 + np.exp(-z))


@dataclass
class TreeNode:
    feature: int = -1
    threshold: float = 0.0
    left: int = -1
    right: int = -1
    value: float = 0.0

    def to_json(self) -> Dict[str, Any]:
        return {
            "feature": self.feature,
            "threshold": round(float(self.threshold), 6),
            "left": self.left,
            "right": self.right,
            "value": round(float(self.value), 6),
        }


class RegressionTree:
    """Small Newton-step regression tree used for logistic gradient boosting."""

    def __init__(
        self,
        max_depth: int,
        min_leaf: int,
        reg_lambda: float,
        min_gain: float,
    ) -> None:
        self.max_depth = max_depth
        self.min_leaf = min_leaf
        self.reg_lambda = reg_lambda
        self.min_gain = min_gain
        self.nodes: List[TreeNode] = []

    def fit(self, X: np.ndarray, grad: np.ndarray, hess: np.ndarray) -> None:
        self.nodes = []
        self._build(X, grad, hess, 0)
        if not self.nodes:
            self.nodes.append(TreeNode(value=0.0))

    def _leaf_value(self, grad: np.ndarray, hess: np.ndarray) -> float:
        return float(-grad.sum() / (hess.sum() + self.reg_lambda))

    def _build(
        self,
        X: np.ndarray,
        grad: np.ndarray,
        hess: np.ndarray,
        depth: int,
    ) -> int:
        idx = len(self.nodes)
        self.nodes.append(TreeNode(value=self._leaf_value(grad, hess)))
        n = X.shape[0]
        if depth >= self.max_depth or n < self.min_leaf * 2:
            return idx

        best_gain = 0.0
        best_feature = -1
        best_threshold = 0.0
        parent_score = float(grad.sum() ** 2 / (hess.sum() + self.reg_lambda))

        for feature in range(X.shape[1]):
            col = X[:, feature]
            order = np.argsort(col, kind="mergesort")
            sorted_col = col[order]
            if sorted_col[0] == sorted_col[-1]:
                continue
            sorted_g = grad[order]
            sorted_h = hess[order]
            cum_g = np.cumsum(sorted_g)
            cum_h = np.cumsum(sorted_h)
            total_g = cum_g[-1]
            total_h = cum_h[-1]
            # Only split where adjacent feature values differ.
            for pos in range(self.min_leaf - 1, n - self.min_leaf):
                if sorted_col[pos] == sorted_col[pos + 1]:
                    continue
                gl = cum_g[pos]
                hl = cum_h[pos]
                gr = total_g - gl
                hr = total_h - hl
                if hl < 1e-9 or hr < 1e-9:
                    continue
                gain = (
                    gl * gl / (hl + self.reg_lambda)
                    + gr * gr / (hr + self.reg_lambda)
                    - parent_score
                )
                if gain > best_gain:
                    best_gain = float(gain)
                    best_feature = feature
                    best_threshold = float((sorted_col[pos] + sorted_col[pos + 1]) / 2.0)

        if best_feature < 0 or best_gain < self.min_gain:
            return idx

        left_mask = X[:, best_feature] <= best_threshold
        right_mask = ~left_mask
        if int(left_mask.sum()) < self.min_leaf or int(right_mask.sum()) < self.min_leaf:
            return idx

        self.nodes[idx].feature = best_feature
        self.nodes[idx].threshold = best_threshold
        left_idx = self._build(X[left_mask], grad[left_mask], hess[left_mask], depth + 1)
        right_idx = self._build(X[right_mask], grad[right_mask], hess[right_mask], depth + 1)
        self.nodes[idx].left = left_idx
        self.nodes[idx].right = right_idx
        return idx

    def predict_raw(self, X: np.ndarray) -> np.ndarray:
        out = np.zeros(X.shape[0], dtype=np.float64)
        for i in range(X.shape[0]):
            node_idx = 0
            while True:
                node = self.nodes[node_idx]
                if node.feature < 0 or node.left < 0 or node.right < 0:
                    out[i] = node.value
                    break
                if X[i, node.feature] <= node.threshold:
                    node_idx = node.left
                else:
                    node_idx = node.right
        return out


class GradientBoostedRanker:
    def __init__(
        self,
        n_estimators: int = 48,
        max_depth: int = 3,
        learning_rate: float = 0.08,
        min_leaf: int = 8,
        reg_lambda: float = 1.0,
        min_gain: float = 1e-4,
    ) -> None:
        self.n_estimators = n_estimators
        self.max_depth = max_depth
        self.learning_rate = learning_rate
        self.min_leaf = min_leaf
        self.reg_lambda = reg_lambda
        self.min_gain = min_gain
        self.base_score = 0.0
        self.trees: List[RegressionTree] = []

    def fit(self, X: np.ndarray, y: np.ndarray) -> "GradientBoostedRanker":
        X = np.asarray(X, dtype=np.float64)
        y = np.clip(np.asarray(y, dtype=np.float64), 0.001, 0.999)
        mean_y = float(np.clip(y.mean(), 0.001, 0.999))
        self.base_score = float(math.log(mean_y / (1.0 - mean_y)))
        margin = np.full(X.shape[0], self.base_score, dtype=np.float64)
        self.trees = []
        for _ in range(self.n_estimators):
            p = sigmoid(margin)
            grad = p - y
            hess = np.maximum(p * (1.0 - p), 1e-6)
            tree = RegressionTree(
                self.max_depth, self.min_leaf, self.reg_lambda, self.min_gain
            )
            tree.fit(X, grad, hess)
            self.trees.append(tree)
            margin += self.learning_rate * tree.predict_raw(X)
        return self

    def predict(self, X: np.ndarray) -> np.ndarray:
        X = np.asarray(X, dtype=np.float64)
        margin = np.full(X.shape[0], self.base_score, dtype=np.float64)
        for tree in self.trees:
            margin += self.learning_rate * tree.predict_raw(X)
        return np.asarray(sigmoid(margin), dtype=np.float64)

    def to_json(self, version: str, metrics: Dict[str, Any], source: str) -> Dict[str, Any]:
        return {
            "version": version,
            "type": "gbdt_logistic",
            "features": FEATURES,
            "base_score": round(self.base_score, 6),
            "learning_rate": round(self.learning_rate, 6),
            "trees": [{"nodes": [n.to_json() for n in tree.nodes]} for tree in self.trees],
            "metrics": metrics,
            "source": source,
            "trained_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        }


def ndcg_at_k(labels: Sequence[float], scores: Sequence[float], k: int) -> float:
    order = sorted(range(len(scores)), key=lambda i: scores[i], reverse=True)
    order = order[:k]
    dcg = 0.0
    for rank, idx in enumerate(order):
        rel = max(0.0, float(labels[idx]))
        dcg += (2.0**rel - 1.0) / math.log2(rank + 2.0)
    ideal = sorted((max(0.0, float(v)) for v in labels), reverse=True)[:k]
    idcg = sum((2.0**rel - 1.0) / math.log2(rank + 2.0) for rank, rel in enumerate(ideal))
    return dcg / idcg if idcg > 0 else 0.0


def evaluate_model(
    model: GradientBoostedRanker,
    X: np.ndarray,
    y: np.ndarray,
    groups: Sequence[str],
) -> Dict[str, Any]:
    if X.shape[0] == 0:
        return {"samples": 0, "ndcg_at_3": 0.0, "precision_at_1": 0.0, "mae": 0.0}
    pred = model.predict(X)
    by_group: Dict[str, List[int]] = {}
    for i, g in enumerate(groups):
        by_group.setdefault(g, []).append(i)
    ndcgs: List[float] = []
    p1: List[float] = []
    for idxs in by_group.values():
        if len(idxs) < 2:
            continue
        labels = [float(y[i]) for i in idxs]
        scores = [float(pred[i]) for i in idxs]
        ndcgs.append(ndcg_at_k(labels, scores, min(3, len(idxs))))
        best_pred = max(range(len(idxs)), key=lambda j: scores[j])
        best_true = max(labels)
        p1.append(1.0 if labels[best_pred] >= 0.75 * best_true and best_true > 0 else 0.0)
    return {
        "samples": int(X.shape[0]),
        "groups": int(len(by_group)),
        "ndcg_at_3": round(float(np.mean(ndcgs)) if ndcgs else 0.0, 4),
        "precision_at_1": round(float(np.mean(p1)) if p1 else 0.0, 4),
        "mae": round(float(np.mean(np.abs(pred - y))), 4),
        "mean_pred": round(float(np.mean(pred)), 4),
    }


def bootstrap_dataset(seed: int = 20261231, n: int = 1800) -> Tuple[np.ndarray, np.ndarray, List[str]]:
    rng = np.random.default_rng(seed)
    X = np.zeros((n, len(FEATURES)), dtype=np.float64)
    # Structured independent-ish features with realistic sparse engagement.
    motion = rng.beta(1.6, 2.4, n)
    audio = rng.beta(1.6, 2.6, n)
    flux = rng.beta(1.4, 3.0, n)
    tips = np.where(rng.random(n) < 0.35, rng.beta(2.0, 2.0, n), 0.0)
    chat = np.where(rng.random(n) < 0.55, rng.beta(1.8, 2.2, n), 0.0)
    viewer = np.where(rng.random(n) < 0.25, rng.beta(1.5, 2.5, n), 0.0)
    breadth = np.where(tips > 0, rng.beta(2.0, 2.0, n), 0.0)
    goal = np.where(rng.random(n) < 0.12, 1.0, 0.0)
    combo = np.clip(
        0.3 * (motion > 0.45)
        + 0.3 * (audio > 0.45)
        + 0.4 * (tips > 0.25)
        + 0.3 * (chat > 0.35)
        + 0.2 * (viewer > 0.3),
        0.0,
        1.0,
    )
    quality = np.where(rng.random(n) < 0.08, rng.beta(1.0, 5.0, n), rng.uniform(0.75, 1.0, n))
    onset = rng.beta(1.2, 2.8, n)
    duration = rng.uniform(0.4, 0.8, n)
    time_ratio = rng.uniform(0.0, 1.0, n)
    tip_per_tipper = np.where(tips > 0, rng.beta(1.5, 2.5, n), 0.0)
    motion_accel = rng.beta(1.2, 2.8, n)
    signal_abs = np.clip(0.5 * np.maximum(motion, audio) + 0.5 * np.maximum(tips, chat), 0.0, 1.0)

    feats = [
        motion,
        audio,
        flux,
        tips,
        chat,
        viewer,
        breadth,
        goal,
        combo,
        quality,
        onset,
        duration,
        time_ratio,
        tip_per_tipper,
        motion_accel,
        signal_abs,
    ]
    for j, col in enumerate(feats):
        X[:, j] = col

    logit = (
        -3.2
        + 2.6 * motion
        + 2.4 * audio
        + 1.3 * flux
        + 3.2 * tips
        + 1.9 * chat
        + 1.5 * viewer
        + 1.4 * breadth
        + 0.9 * goal
        + 1.6 * combo
        + 2.1 * (quality - 0.8)
        + 0.7 * onset
        + 0.4 * duration
        - 0.5 * np.abs(time_ratio - 0.5)
        + 0.9 * tip_per_tipper
        + 0.6 * motion_accel
        + 1.1 * signal_abs
    )
    prob = np.asarray(sigmoid(logit), dtype=np.float64)
    noise = rng.normal(0.0, 0.16, n)
    y = np.clip(prob * 0.75 + rng.binomial(1, prob) * 0.25 + noise, 0.0, 1.0)
    groups = [f"perf-{i % 45}" for i in range(n)]
    return X, y, groups


def supabase_request(
    base_url: str,
    key: str,
    path: str,
    params: Dict[str, str],
) -> List[Dict[str, Any]]:
    qs = urllib.parse.urlencode(params)
    url = f"{base_url.rstrip('/')}/rest/v1/{path}?{qs}"
    req = urllib.request.Request(
        url,
        headers={
            "apikey": key,
            "Authorization": f"Bearer {key}",
            "Accept": "application/json",
            "User-Agent": "chuglii-ml/1.0",
        },
    )
    with urllib.request.urlopen(req, timeout=60) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    return data if isinstance(data, list) else []


def live_dataset(
    base_url: str, key: str, limit: int
) -> Tuple[np.ndarray, np.ndarray, List[str], List[str]]:
    clips = supabase_request(
        base_url,
        key,
        "clips",
        {
            "select": "id,performer_key,recording_id,kind,score,view_count,like_count,feature_json,created_at",
            "status": "eq.ready",
            "deleted_at": "is.null",
            "order": "created_at.desc",
            "limit": str(limit),
        },
    )
    feedback = supabase_request(
        base_url,
        key,
        "clip_feedback",
        {
            "select": "clip_id,event_type,completion_pct",
            "event_type": "in.(watch,complete)",
            "order": "created_at.desc",
            "limit": str(min(limit * 8, 50000)),
        },
    )
    fb_by_clip: Dict[str, List[float]] = {}
    for row in feedback:
        clip_id = str(row.get("clip_id") or "")
        comp = row.get("completion_pct")
        if clip_id and isinstance(comp, (int, float)):
            fb_by_clip.setdefault(clip_id, []).append(float(comp))

    xs: List[List[float]] = []
    ys: List[float] = []
    ids: List[str] = []
    groups: List[str] = []
    for clip in clips:
        feat = clip.get("feature_json")
        if not isinstance(feat, dict) or not feat:
            continue
        try:
            vec = [float(feat.get(name, 0.0) or 0.0) for name in FEATURES]
        except (TypeError, ValueError):
            continue
        views = max(0, int(clip.get("view_count") or 0))
        likes = max(0, int(clip.get("like_count") or 0))
        score = max(0.0, min(1.0, float(clip.get("score") or 0.0)))
        comps = fb_by_clip.get(str(clip.get("id") or ""), [])
        if comps:
            completion = max(0.0, min(1.0, sum(comps) / len(comps)))
            label = (
                0.55 * completion
                + 0.25 * min(1.0, (likes / max(views, 1)) * 10.0)
                + 0.20 * min(1.0, math.log1p(views) / math.log1p(100.0))
            )
        else:
            label = (
                0.55 * score
                + 0.25 * min(1.0, (likes / max(views, 1)) * 10.0)
                + 0.20 * min(1.0, math.log1p(views) / math.log1p(100.0))
            )
        xs.append(vec)
        ys.append(label)
        ids.append(str(clip.get("id") or ""))
        groups.append(str(clip.get("performer_key") or "unknown"))
    return np.asarray(xs, dtype=np.float64), np.asarray(ys, dtype=np.float64), groups, ids


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bootstrap", action="store_true", help="train on deterministic synthetic data")
    parser.add_argument("--out", default=DEFAULT_MODEL, help="model JSON output path")
    parser.add_argument("--version", default="", help="model version string")
    parser.add_argument("--limit", type=int, default=5000, help="max live clips to load")
    parser.add_argument("--estimators", type=int, default=48)
    parser.add_argument("--max-depth", type=int, default=3)
    parser.add_argument("--learning-rate", type=float, default=0.08)
    parser.add_argument("--min-leaf", type=int, default=8)
    args = parser.parse_args()

    if args.bootstrap:
        X, y, groups = bootstrap_dataset()
        source = "bootstrap-synthetic-v1"
        version = args.version or "gbdt-bootstrap-v1"
    else:
        base_url = os.environ.get("SUPABASE_URL", "").strip()
        key = os.environ.get("SUPABASE_SERVICE_ROLE_KEY", "").strip()
        if not base_url or not key:
            print("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required unless --bootstrap is used", file=sys.stderr)
            return 2
        X, y, groups, _ids = live_dataset(base_url, key, args.limit)
        source = "supabase-live"
        version = args.version or time.strftime("gbdt-live-%Y%m%d", time.gmtime())
        if X.shape[0] < 30:
            print(
                f"only {X.shape[0]} labelled clips with feature_json; keeping bootstrap model",
                file=sys.stderr,
            )
            return 1

    # Group-aware holdout: hold out ~20% of performers so metrics measure
    # generalization to unseen rooms rather than memorized clips.
    unique_groups = sorted(set(groups))
    rng = random.Random(1337)
    rng.shuffle(unique_groups)
    holdout = set(unique_groups[: max(1, len(unique_groups) // 5)])
    train_mask = np.array([g not in holdout for g in groups], dtype=bool)
    test_mask = ~train_mask
    if not train_mask.any() or not test_mask.any():
        train_mask = np.ones(X.shape[0], dtype=bool)
        test_mask = np.ones(X.shape[0], dtype=bool)

    model = GradientBoostedRanker(
        n_estimators=args.estimators,
        max_depth=args.max_depth,
        learning_rate=args.learning_rate,
        min_leaf=args.min_leaf,
    )
    model.fit(X[train_mask], y[train_mask])
    metrics = {
        "train": evaluate_model(model, X[train_mask], y[train_mask], [groups[i] for i in np.where(train_mask)[0]]),
        "holdout": evaluate_model(model, X[test_mask], y[test_mask], [groups[i] for i in np.where(test_mask)[0]]),
    }
    payload = model.to_json(version, metrics, source)
    out_path = os.path.abspath(args.out)
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    with open(out_path, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, indent=2)
        fh.write("\n")
    print(json.dumps({"out": out_path, "version": version, "metrics": metrics}, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
