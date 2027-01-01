package processnode

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"strings"
	"sync"
)

// momentFeatureNames is the fixed feature order shared with
// backend/ml/train_ranker.py. Models may list a subset/subset order in their
// JSON, in which case features are looked up by name.
var momentFeatureNames = []string{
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
}

//go:embed moment_ranker_default.json
var defaultMomentRankerJSON []byte

type rankerNode struct {
	Feature   int     `json:"feature"`
	Threshold float64 `json:"threshold"`
	Left      int     `json:"left"`
	Right     int     `json:"right"`
	Value     float64 `json:"value"`
}

type rankerTree struct {
	Nodes []rankerNode `json:"nodes"`
}

// MomentRanker is a logistic-loss gradient-boosted tree ensemble exported by
// backend/ml/train_ranker.py. Trees are evaluated in pure Go so the processor
// and clipworker need no Python/ONNX runtime at inference time.
type MomentRanker struct {
	Version      string         `json:"version"`
	Type         string         `json:"type"`
	Features     []string       `json:"features"`
	BaseScore    float64        `json:"base_score"`
	LearningRate float64        `json:"learning_rate"`
	Trees        []rankerTree   `json:"trees"`
	Metrics      map[string]any `json:"metrics,omitempty"`
	Source       string         `json:"source,omitempty"`
	TrainedAt    string         `json:"trained_at,omitempty"`
}

func parseMomentRanker(data []byte) (*MomentRanker, error) {
	var model MomentRanker
	if err := json.Unmarshal(data, &model); err != nil {
		return nil, fmt.Errorf("parse moment ranker: %w", err)
	}
	if model.Type != "" && model.Type != "gbdt_logistic" {
		return nil, fmt.Errorf("unsupported moment ranker type %q", model.Type)
	}
	if len(model.Features) == 0 || len(model.Trees) == 0 {
		return nil, fmt.Errorf("moment ranker model is empty")
	}
	if model.LearningRate <= 0 {
		model.LearningRate = 0.08
	}
	for ti, tree := range model.Trees {
		if len(tree.Nodes) == 0 {
			return nil, fmt.Errorf("moment ranker tree %d has no nodes", ti)
		}
		for ni, node := range tree.Nodes {
			if node.Feature >= len(model.Features) {
				return nil, fmt.Errorf("moment ranker tree %d node %d feature %d out of range", ti, ni, node.Feature)
			}
			if node.Feature >= 0 && (node.Left < 0 || node.Left >= len(tree.Nodes) || node.Right < 0 || node.Right >= len(tree.Nodes)) {
				return nil, fmt.Errorf("moment ranker tree %d node %d has invalid child", ti, ni)
			}
		}
	}
	return &model, nil
}

func (m *MomentRanker) evalTree(tree rankerTree, values []float64) float64 {
	if len(tree.Nodes) == 0 {
		return 0
	}
	idx := 0
	for steps := 0; steps <= len(tree.Nodes); steps++ {
		if idx < 0 || idx >= len(tree.Nodes) {
			return 0
		}
		node := tree.Nodes[idx]
		if node.Feature < 0 || node.Left < 0 || node.Right < 0 {
			return sanitizeTreeValue(node.Value)
		}
		if values[node.Feature] <= node.Threshold {
			idx = node.Left
		} else {
			idx = node.Right
		}
	}
	return 0
}

func sanitizeTreeValue(v float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return 0
	}
	return v
}

// Score returns a calibrated probability in (0,1) for the candidate features.
func (m *MomentRanker) Score(features map[string]float64) float64 {
	if m == nil || len(m.Features) == 0 {
		return 0
	}
	values := make([]float64, len(m.Features))
	for i, name := range m.Features {
		v := features[name]
		if math.IsNaN(v) || math.IsInf(v, 0) {
			v = 0
		}
		// Clamp extreme feature values so a corrupt input cannot blow up trees.
		if v < -10 {
			v = -10
		} else if v > 10 {
			v = 10
		}
		values[i] = v
	}
	raw := m.BaseScore
	for _, tree := range m.Trees {
		raw += m.LearningRate * m.evalTree(tree, values)
	}
	if raw > 30 {
		raw = 30
	} else if raw < -30 {
		raw = -30
	}
	return 1.0 / (1.0 + math.Exp(-raw))
}

var (
	momentRankerOnce sync.Once
	momentRanker     *MomentRanker
	momentRankerErr  error
)

// defaultMomentRanker lazily loads MOMENT_RANKER_MODEL when set, otherwise the
// embedded bootstrap model. A broken override falls back to the embedded model.
func defaultMomentRanker() *MomentRanker {
	momentRankerOnce.Do(func() {
		if path := strings.TrimSpace(os.Getenv("MOMENT_RANKER_MODEL")); path != "" {
			if data, err := os.ReadFile(path); err == nil {
				if model, perr := parseMomentRanker(data); perr == nil {
					momentRanker = model
					return
				} else {
					momentRankerErr = perr
				}
			}
		}
		if model, err := parseMomentRanker(defaultMomentRankerJSON); err == nil {
			momentRanker = model
			return
		} else {
			momentRankerErr = err
		}
	})
	return momentRanker
}

func momentRankerVersion() string {
	if model := defaultMomentRanker(); model != nil {
		return model.Version
	}
	return "heuristic"
}

// scoreMomentCandidate blends the learned ranker (when available) with the
// deterministic heuristic score so a missing/disabled model degrades safely.
func scoreMomentCandidate(features map[string]float64, heuristic float64) (float64, string) {
	model := defaultMomentRanker()
	if model == nil {
		return math.Round(heuristic*1000) / 1000, "heuristic"
	}
	modelScore := model.Score(features)
	// A small heuristic anchor keeps scores stable on tiny/degenerate feature
	// vectors while the learned model remains the dominant signal.
	final := 0.85*modelScore + 0.15*clamp01(heuristic)
	return math.Round(final*1000) / 1000, model.Version
}

func clamp01(v float64) float64 {
	if math.IsNaN(v) || v < 0 {
		return 0
	}
	if v > 1 {
		return 1
	}
	return v
}
