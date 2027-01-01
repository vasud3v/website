package processnode

import (
	"math"
	"strings"
	"testing"
	"time"

	"github.com/teacat/chaturbate-dvr/database"
)

func TestRobustNormalizeResistsOutliers(t *testing.T) {
	zeros := robustNormalize(make([]float64, 10))
	for i, v := range zeros {
		if v != 0 {
			t.Fatalf("expected all-zero output, got index %d = %v", i, v)
		}
	}

	// A single huge outlier must not crush the normal activity band to ~0 the
	// way min/max normalization does.
	vals := make([]float64, 100)
	for i := range vals {
		vals[i] = 0.2 + 0.05*float64(i%3)
	}
	vals[50] = 1000
	out := robustNormalize(vals)
	if out[50] < 0.7 {
		t.Fatalf("expected outlier normalized high, got %v", out[50])
	}
	normalMax := 0.0
	for i, v := range out {
		if i == 50 {
			continue
		}
		if v > normalMax {
			normalMax = v
		}
		if v < 0 || v > 1 {
			t.Fatalf("normalized value out of range at %d: %v", i, v)
		}
	}
	if normalMax <= 0.05 || normalMax >= out[50] {
		t.Fatalf("expected normal activity preserved below outlier, normalMax=%v outlier=%v", normalMax, out[50])
	}
}

func TestEstimateReactionLag(t *testing.T) {
	buckets := []database.EngagementBucket{{T: 50, TipTokens: 100}}
	tip := make([]float64, 1)
	tip[0] = 200
	empty := make([]float64, 400)

	if got := estimateReactionLag(nil, nil, nil, nil, empty, 400); got != 10 {
		t.Fatalf("expected default lag 10 without buckets, got %d", got)
	}
	if got := estimateReactionLag(buckets, tip, make([]float64, 1), make([]float64, 1), empty, 400); got != 10 {
		t.Fatalf("expected default lag 10 without AV signal, got %d", got)
	}

	// AV event at t=100 with engagement recorded at t=115 implies a 15s lag,
	// which is outside the 10s default window.
	av := make([]float64, 300)
	av[100] = 1
	buckets = []database.EngagementBucket{{T: 115, TipTokens: 100}}
	tip = []float64{200}
	chat := []float64{0}
	viewers := []float64{0}
	if got := estimateReactionLag(buckets, tip, chat, viewers, av, 300); got != 15 {
		t.Fatalf("expected estimated lag 15, got %d", got)
	}
}

func TestParseAudioFeaturesSpectral(t *testing.T) {
	out := strings.Join([]string{
		"frame:0 pts_time:5.0",
		"lavfi.astats.Overall.RMS_level=-12.0",
		"lavfi.aspectralstats.1.flux=0.35",
		"lavfi.aspectralstats.1.centroid=1200.5",
		"lavfi.aspectralstats.1.entropy=0.7",
		"lavfi.aspectralstats.1.flatness=0.02",
		"frame:1 pts_time:6.0",
		"lavfi.astats.Overall.RMS_level=-inf",
		"lavfi.aspectralstats.1.flux=NaN",
	}, "\n")
	set := parseAudioFeatures(out)
	if !set.hasAny() {
		t.Fatal("expected features to be parsed")
	}
	if math.Abs(set.Energy[5]-33.0/45.0) > 0.01 {
		t.Fatalf("unexpected energy: %v", set.Energy[5])
	}
	if set.Flux[5] != 0.35 || set.Centroid[5] != 1200.5 || set.Entropy[5] != 0.7 || set.Flatness[5] != 0.02 {
		t.Fatalf("unexpected spectral features: %+v", set)
	}
	if _, ok := set.Flux[6]; ok {
		t.Fatal("expected NaN flux to be ignored")
	}
}

func TestFeaturesAtContractAndQuality(t *testing.T) {
	quality := frameQualityStats{
		Motion: map[int]float64{},
		YAVG:   map[int]float64{},
		BadSec: map[int]bool{},
	}
	for i := 95; i <= 110; i++ {
		quality.Motion[i] = 1.0
		quality.BadSec[i] = true // black/frozen stretch
	}
	for i := 215; i <= 232; i++ {
		quality.Motion[i] = 0.7
		quality.YAVG[i] = 110
	}
	audio := audioFeatureSet{
		Energy: map[int]float64{220: 0.8, 221: 0.8},
		Flux:   map[int]float64{220: 0.6, 221: 0.6},
	}
	buckets := []database.EngagementBucket{
		{T: 230, TipTokens: 400, UniqueTippers: 5, UniqueChatters: 6, GoalHit: true},
	}
	sel := selectMomentWindowsFull(quality, audio, buckets, 400, 2)
	if len(sel.Peaks) == 0 || len(sel.Candidates) == 0 {
		t.Fatalf("expected selection and candidates, got %+v", sel)
	}
	best := sel.Peaks[0]
	if best.StartSec < 205 || best.StartSec > 235 {
		t.Fatalf("expected bright action moment near 220s, got %d", best.StartSec)
	}
	if best.DurationSec < 12 || best.DurationSec > 20 {
		t.Fatalf("expected action-envelope duration 12..20s, got %d", best.DurationSec)
	}
	if len(best.Features) != len(momentFeatureNames) {
		t.Fatalf("expected %d features, got %d: %+v", len(momentFeatureNames), len(best.Features), best.Features)
	}
	for _, name := range momentFeatureNames {
		v, ok := best.Features[name]
		if !ok {
			t.Fatalf("missing feature %q", name)
		}
		if math.IsNaN(v) || v < 0 || v > 1 {
			t.Fatalf("feature %q out of range: %v", name, v)
		}
	}
	if best.Features["audio_flux"] <= 0 {
		t.Fatalf("expected audio_flux feature populated, got %+v", best.Features)
	}
	if best.Features["combo"] <= 0 || best.Features["tipper_breadth"] <= 0 || best.Features["goal_hit"] != 1 {
		t.Fatalf("expected engagement features populated, got %+v", best.Features)
	}
	if best.ModelVersion == "" || best.Score <= 0 || best.HeuristicScore <= 0 {
		t.Fatalf("expected model scoring metadata, got %+v", best)
	}

	selectedCount := 0
	for _, c := range sel.Candidates {
		if c.Selected {
			selectedCount++
		}
		if c.Features == nil || c.DurationSec <= 0 || c.ModelVersion == "" {
			t.Fatalf("incomplete candidate %+v", c)
		}
	}
	if selectedCount != len(sel.Peaks) {
		t.Fatalf("expected %d selected candidates, got %d", len(sel.Peaks), selectedCount)
	}
}

func TestSelectMomentWindowsDiversityAndBadQuality(t *testing.T) {
	quality := frameQualityStats{
		Motion: map[int]float64{},
		YAVG:   map[int]float64{},
		BadSec: map[int]bool{},
	}
	// Black motion-heavy stretch should never win over a lower-motion bright
	// stretch, and two same-reason peaks within 45s should not both be picked.
	for i := 96; i <= 112; i++ {
		quality.Motion[i] = 1.0
		quality.BadSec[i] = true
	}
	for i := 198; i <= 206; i++ {
		quality.Motion[i] = 0.8
		quality.YAVG[i] = 100
	}
	for i := 232; i <= 240; i++ {
		quality.Motion[i] = 0.65
		quality.YAVG[i] = 100
	}
	sel := selectMomentWindowsFull(quality, audioFeatureSet{}, nil, 400, 3)
	if len(sel.Peaks) != 1 {
		t.Fatalf("expected same-reason peaks within 45s to collapse to 1, got %+v", sel.Peaks)
	}
	if sel.Peaks[0].StartSec < 185 || sel.Peaks[0].StartSec > 215 {
		t.Fatalf("expected first bright peak chosen, got %+v", sel.Peaks[0])
	}
}

func TestMomentRankerEvalAndFallback(t *testing.T) {
	if _, err := parseMomentRanker([]byte("{")); err == nil {
		t.Fatal("expected invalid JSON to fail")
	}
	if _, err := parseMomentRanker([]byte(`{"type":"gbdt_logistic","features":["motion"],"trees":[]}`)); err == nil {
		t.Fatal("expected empty trees to fail")
	}
	if _, err := parseMomentRanker([]byte(`{"type":"gbdt_logistic","features":["motion"],"trees":[{"nodes":[{"feature":2,"threshold":0.5,"left":-1,"right":-1,"value":0}]}]}`)); err == nil {
		t.Fatal("expected out-of-range feature index to fail")
	}
	if _, err := parseMomentRanker([]byte(`{"type":"unknown","features":["motion"],"trees":[{"nodes":[{"feature":-1,"threshold":0,"left":-1,"right":-1,"value":0}]}]}`)); err == nil {
		t.Fatal("expected unsupported model type to fail")
	}

	model, err := parseMomentRanker(defaultMomentRankerJSON)
	if err != nil {
		t.Fatalf("embedded bootstrap model failed to parse: %v", err)
	}
	if model.Version == "" || momentRankerVersion() != model.Version {
		t.Fatalf("unexpected model version %q / %q", model.Version, momentRankerVersion())
	}

	weak := make(map[string]float64)
	strong := make(map[string]float64)
	for _, name := range momentFeatureNames {
		weak[name] = 0.05
		strong[name] = 0.9
	}
	weak["quality"] = 0
	strong["quality"] = 1
	weakScore := model.Score(weak)
	strongScore := model.Score(strong)
	if weakScore <= 0 || weakScore >= 1 || strongScore <= 0 || strongScore >= 1 {
		t.Fatalf("expected probabilities in (0,1), got weak=%v strong=%v", weakScore, strongScore)
	}
	if strongScore <= weakScore {
		t.Fatalf("expected strong feature vector to outscore weak, weak=%v strong=%v", weakScore, strongScore)
	}

	final, version := scoreMomentCandidate(strong, 0.5)
	if version != model.Version || final <= 0 || final > 1 {
		t.Fatalf("unexpected blended score/version: %v %q", final, version)
	}
	// Unknown feature names and NaNs must not panic or poison the score.
	corrupt := map[string]float64{"motion": math.NaN(), "audio": math.Inf(1), "unknown": 5}
	if s := model.Score(corrupt); s <= 0 || s >= 1 || math.IsNaN(s) {
		t.Fatalf("unexpected score for corrupt features: %v", s)
	}
}

func TestSpotlightBanditDecision(t *testing.T) {
	now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
	existing := &database.PerformerHighlight{
		ClipURL:   "https://files.catbox.moe/a.mp4",
		Score:     0.9,
		UpdatedAt: now.Add(-1 * time.Hour),
	}

	if replace, _, _ := spotlightBanditDecision(existing, 0.5, database.PerformerClipStats{}, now); replace {
		t.Fatal("expected no bandit replacement without feedback")
	}
	locked := *existing
	locked.Locked = true
	stats := database.PerformerClipStats{WatchEvents: 20, AvgCompletion: 0.1, TotalViews: 100, TotalLikes: 0}
	if replace, _, _ := spotlightBanditDecision(&locked, 0.99, stats, now); replace {
		t.Fatal("locked spotlight must never be replaced")
	}

	// Poor completion + low like rate fatigues the incumbent enough for a
	// comparable fresh candidate to take over.
	incumbent := &database.PerformerHighlight{
		ClipURL:   "https://files.catbox.moe/a.mp4",
		Score:     0.4,
		UpdatedAt: now.Add(-72 * time.Hour),
	}
	poor := database.PerformerClipStats{WatchEvents: 10, AvgCompletion: 0.1, TotalViews: 100, TotalLikes: 1}
	replace, fatigue, explore := spotlightBanditDecision(incumbent, 0.32, poor, now)
	if !replace || fatigue <= 0 || explore <= 0 {
		t.Fatalf("expected fatigued incumbent replacement, replace=%v fatigue=%v explore=%v", replace, fatigue, explore)
	}

	// Strong fresh spotlight keeps its slot against a slightly lower score.
	good := database.PerformerClipStats{WatchEvents: 20, AvgCompletion: 0.9, TotalViews: 500, TotalLikes: 50}
	if replace, _, _ := spotlightBanditDecision(existing, 0.85, good, now); replace {
		t.Fatal("expected healthy fresh spotlight to keep slot")
	}
	if replace, _, _ := spotlightBanditDecision(existing, 0.95, good, now); !replace {
		t.Fatal("expected clearly stronger candidate to replace spotlight")
	}

	// New spotlights get a reduced exploration bonus vs older ones.
	old := *existing
	old.UpdatedAt = now.Add(-72 * time.Hour)
	_, _, freshExplore := spotlightBanditDecision(existing, 0.5, good, now)
	_, _, oldExplore := spotlightBanditDecision(&old, 0.5, good, now)
	if !(freshExplore < oldExplore) {
		t.Fatalf("expected 48h grace period to shrink exploration, fresh=%v old=%v", freshExplore, oldExplore)
	}

	if !shouldReplaceHighlightWithBandit(existing, 0.99, database.PerformerClipStats{}, now) {
		t.Fatal("expected deterministic higher score to replace via wrapper")
	}
}
