package processnode

import (
	"bytes"
	"context"
	"fmt"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/teacat/chaturbate-dvr/config"
	"github.com/teacat/chaturbate-dvr/database"
	"github.com/teacat/chaturbate-dvr/uploader"
)

const (
	highlightDurationSec        = 15
	highlightEdgeMarginSec      = 60
	highlightMinVideoSec        = 120
	highlightPreRollSec         = 6
	highlightSmoothWindowSec    = 7
	highlightMaxBytes           = 20 * 1024 * 1024 // hard 20 MB ceiling (MewPocket small tier)
	highlightMinBytes           = 50 * 1024        // reject corrupt/empty outputs
	highlightFreshnessTTL       = 14 * 24 * time.Hour
	highlightDecayStart         = 3 * 24 * time.Hour
	highlightDarkYAVG           = 22.0
	highlightAnalysisBudget     = 150 * time.Second
	highlightCutBudget          = 90 * time.Second
	highlightUploadBudget       = 75 * time.Second
	highlightHostTimeout        = 45 * time.Second
	fileDitchWAFCooldown        = 30 * time.Minute
	highlightMomentsPerRecord   = 3
	highlightMomentMinScoreFrac = 0.35
)

var (
	fileDitchCooldownMu    sync.Mutex
	fileDitchCooldownUntil time.Time
)

func isFileDitchCoolingDown(now time.Time) bool {
	fileDitchCooldownMu.Lock()
	defer fileDitchCooldownMu.Unlock()
	return now.Before(fileDitchCooldownUntil)
}

func tripFileDitchWAFCooldown(now time.Time) {
	fileDitchCooldownMu.Lock()
	fileDitchCooldownUntil = now.Add(fileDitchWAFCooldown)
	fileDitchCooldownMu.Unlock()
}

var (
	sceneScoreRe  = regexp.MustCompile(`lavfi\.scene_score=([0-9]*\.?[0-9]+)`)
	ptsTimeRe     = regexp.MustCompile(`pts_time:([0-9]*\.?[0-9]+)`)
	rmsLevelRe    = regexp.MustCompile(`lavfi\.astats\.Overall\.RMS_level=(-?[0-9]*\.?[0-9]+|-inf)`)
	spectralRe    = regexp.MustCompile(`lavfi\.aspectralstats\.1\.(flux|centroid|entropy|flatness)=([0-9eE+\-.]+)`)
	yavgRe        = regexp.MustCompile(`lavfi\.signalstats\.YAVG=([0-9]*\.?[0-9]+)`)
	blackStartRe  = regexp.MustCompile(`black_start:([0-9]*\.?[0-9]+)`)
	blackEndRe    = regexp.MustCompile(`black_end:([0-9]*\.?[0-9]+)`)
	freezeStartRe = regexp.MustCompile(`freeze_start:\s*([0-9]*\.?[0-9]+)`)
	freezeEndRe   = regexp.MustCompile(`freeze_end:\s*([0-9]*\.?[0-9]+)`)
)

// frameQualityStats captures per-second visual health flags parsed from a
// single FFmpeg analysis pass (blackdetect + freezedetect + signalstats).
type frameQualityStats struct {
	Motion map[int]float64
	YAVG   map[int]float64
	BadSec map[int]bool // black or frozen seconds (BRB / AFK / loading)
}

// audioFeatureSet is the per-second audio description used by the moment
// ranker. Energy is RMS loudness (0..1), Flux/Centroid/Entropy/Flatness are
// from FFmpeg aspectralstats; Flux captures timbre/onset changes (speech,
// reactions, music hits) that loudness alone misses.
type audioFeatureSet struct {
	Energy   map[int]float64
	Flux     map[int]float64
	Centroid map[int]float64
	Entropy  map[int]float64
	Flatness map[int]float64
}

func (a audioFeatureSet) hasAny() bool {
	return len(a.Energy) > 0 || len(a.Flux) > 0
}

func audioSetFromEnergy(energy map[int]float64) audioFeatureSet {
	return audioFeatureSet{Energy: energy}
}

type highlightPeak struct {
	StartSec       int
	DurationSec    int
	Score          float64
	HeuristicScore float64
	ModelVersion   string
	Reason         string
	Features       map[string]float64
}

func highlightsEnabled() bool {
	v := strings.ToLower(strings.TrimSpace(os.Getenv("PROCESSOR_HIGHLIGHTS_ENABLED")))
	return v != "0" && v != "false" && v != "no" && v != "off"
}

// shouldReplaceHighlight returns true when a candidate moment should replace
// the performer's current highlight clip: no existing clip, strictly higher
// score (after gentle age decay past 3 days), or older than 14 days.
// Manually locked clips are never replaced automatically.
func shouldReplaceHighlight(existing *database.PerformerHighlight, newScore float64, now time.Time) bool {
	if existing == nil || existing.ClipURL == "" {
		return true
	}
	if existing.Locked {
		return false
	}
	effectiveScore := existing.Score
	if !existing.UpdatedAt.IsZero() {
		age := now.Sub(existing.UpdatedAt)
		if age >= highlightFreshnessTTL {
			return true
		}
		if age > highlightDecayStart {
			frac := float64(age-highlightDecayStart) / float64(highlightFreshnessTTL-highlightDecayStart)
			if frac > 1 {
				frac = 1
			}
			// Decay linearly from 1.0x at 3d to 0.5x at 14d so great new shows
			// can naturally refresh an aging spotlight clip.
			effectiveScore *= 1.0 - 0.5*frac
		}
	}
	return newScore > effectiveScore
}

// parseTimeRanges marks integer seconds covered by FFmpeg start/end filter logs.
func parseTimeRanges(out string, startRe, endRe *regexp.Regexp, dst map[int]bool) {
	openStart := -1.0
	for _, line := range strings.Split(out, "\n") {
		if m := startRe.FindStringSubmatch(line); len(m) == 2 {
			if v, err := strconv.ParseFloat(m[1], 64); err == nil && v >= 0 {
				openStart = v
			}
		}
		if m := endRe.FindStringSubmatch(line); len(m) == 2 && openStart >= 0 {
			if v, err := strconv.ParseFloat(m[1], 64); err == nil && v >= openStart {
				for s := int(math.Floor(openStart)); s <= int(math.Ceil(v)); s++ {
					dst[s] = true
				}
			}
			openStart = -1.0
		}
	}
}

// parseFrameQuality extracts motion score, brightness (YAVG), and black/frozen
// seconds from a single FFmpeg metadata pass.
func parseFrameQuality(out string) frameQualityStats {
	stats := frameQualityStats{
		Motion: make(map[int]float64),
		YAVG:   make(map[int]float64),
		BadSec: make(map[int]bool),
	}
	curSec := -1
	for _, line := range strings.Split(out, "\n") {
		if m := ptsTimeRe.FindStringSubmatch(line); len(m) == 2 {
			if t, err := strconv.ParseFloat(m[1], 64); err == nil && t >= 0 {
				curSec = int(math.Floor(t))
			}
			continue
		}
		if curSec >= 0 {
			if m := sceneScoreRe.FindStringSubmatch(line); len(m) == 2 {
				if v, err := strconv.ParseFloat(m[1], 64); err == nil && !math.IsNaN(v) && v >= 0 {
					if v > stats.Motion[curSec] {
						stats.Motion[curSec] = v
					}
				}
			}
			if m := yavgRe.FindStringSubmatch(line); len(m) == 2 {
				if v, err := strconv.ParseFloat(m[1], 64); err == nil && !math.IsNaN(v) && v >= 0 {
					stats.YAVG[curSec] = v
				}
			}
		}
	}
	parseTimeRanges(out, blackStartRe, blackEndRe, stats.BadSec)
	parseTimeRanges(out, freezeStartRe, freezeEndRe, stats.BadSec)
	return stats
}

// parseSceneScores extracts per-second motion scores from FFmpeg metadata output.
func parseSceneScores(out string) map[int]float64 {
	scores := make(map[int]float64)
	curSec := -1
	for _, line := range strings.Split(out, "\n") {
		if m := ptsTimeRe.FindStringSubmatch(line); len(m) == 2 {
			if t, err := strconv.ParseFloat(m[1], 64); err == nil && t >= 0 {
				curSec = int(math.Floor(t))
			}
			continue
		}
		if curSec >= 0 {
			if m := sceneScoreRe.FindStringSubmatch(line); len(m) == 2 {
				if v, err := strconv.ParseFloat(m[1], 64); err == nil && !math.IsNaN(v) && v >= 0 {
					if v > scores[curSec] {
						scores[curSec] = v
					}
				}
			}
		}
	}
	return scores
}

// parseAudioRMS converts FFmpeg astats RMS_level dB values into positive energy
// scores (higher = louder), ignoring silence below -45 dB.
func parseAudioRMS(out string) map[int]float64 {
	energy := make(map[int]float64)
	curSec := -1
	for _, line := range strings.Split(out, "\n") {
		if m := ptsTimeRe.FindStringSubmatch(line); len(m) == 2 {
			if t, err := strconv.ParseFloat(m[1], 64); err == nil && t >= 0 {
				curSec = int(math.Floor(t))
			}
			continue
		}
		if curSec >= 0 {
			if m := rmsLevelRe.FindStringSubmatch(line); len(m) == 2 {
				if m[1] == "-inf" {
					continue
				}
				db, err := strconv.ParseFloat(m[1], 64)
				if err != nil || math.IsNaN(db) || db < -45 {
					continue
				}
				// Map [-45 dB, 0 dB] -> [0, 1]
				norm := (db + 45.0) / 45.0
				if norm > 1 {
					norm = 1
				}
				if norm > energy[curSec] {
					energy[curSec] = norm
				}
			}
		}
	}
	return energy
}

// parseAudioFeatures extends parseAudioRMS with spectral flux/centroid/
// entropy/flatness from FFmpeg aspectralstats in one pass. Flux tracks timbre
// and onset changes (speech, reactions, music hits) which plain loudness
// misses.
func parseAudioFeatures(out string) audioFeatureSet {
	set := audioFeatureSet{
		Energy:   make(map[int]float64),
		Flux:     make(map[int]float64),
		Centroid: make(map[int]float64),
		Entropy:  make(map[int]float64),
		Flatness: make(map[int]float64),
	}
	curSec := -1
	for _, line := range strings.Split(out, "\n") {
		if m := ptsTimeRe.FindStringSubmatch(line); len(m) == 2 {
			if t, err := strconv.ParseFloat(m[1], 64); err == nil && t >= 0 {
				curSec = int(math.Floor(t))
			}
			continue
		}
		if curSec < 0 {
			continue
		}
		if m := rmsLevelRe.FindStringSubmatch(line); len(m) == 2 && m[1] != "-inf" {
			if db, err := strconv.ParseFloat(m[1], 64); err == nil && !math.IsNaN(db) && db >= -45 {
				norm := (db + 45.0) / 45.0
				if norm > 1 {
					norm = 1
				}
				if norm > set.Energy[curSec] {
					set.Energy[curSec] = norm
				}
			}
			continue
		}
		if m := spectralRe.FindStringSubmatch(line); len(m) == 3 {
			v, err := strconv.ParseFloat(m[2], 64)
			if err != nil || math.IsNaN(v) || math.IsInf(v, 0) || v < 0 {
				continue
			}
			switch m[1] {
			case "flux":
				if v > set.Flux[curSec] {
					set.Flux[curSec] = v
				}
			case "centroid":
				if v > set.Centroid[curSec] {
					set.Centroid[curSec] = v
				}
			case "entropy":
				if v > set.Entropy[curSec] {
					set.Entropy[curSec] = v
				}
			case "flatness":
				if v > set.Flatness[curSec] {
					set.Flatness[curSec] = v
				}
			}
		}
	}
	return set
}

func normalizeSeries(vals []float64) []float64 {
	n := len(vals)
	out := make([]float64, n)
	if n == 0 {
		return out
	}
	var sum float64
	for _, v := range vals {
		sum += v
	}
	mean := sum / float64(n)
	var sq float64
	for _, v := range vals {
		d := v - mean
		sq += d * d
	}
	std := math.Sqrt(sq / float64(n))
	if std < 1e-6 {
		return out
	}
	for i, v := range vals {
		z := (v - mean) / std
		if z < 0 {
			z = 0
		}
		if z > 5 {
			z = 5
		}
		out[i] = z / 5.0
	}
	return out
}

func parseRecordingTimestamp(ts string) time.Time {
	ts = strings.TrimSpace(ts)
	if ts == "" {
		return time.Time{}
	}
	for _, layout := range []string{
		time.RFC3339Nano,
		time.RFC3339,
		"2006-01-02T15:04:05",
		"2006-01-02 15:04:05.999999-07:00",
		"2006-01-02 15:04:05-07:00",
		"2006-01-02 15:04:05",
	} {
		if t, err := time.Parse(layout, ts); err == nil {
			return t.UTC()
		}
	}
	return time.Time{}
}

func rollingAverage(vals []float64, window int) []float64 {
	n := len(vals)
	out := make([]float64, n)
	if n == 0 || window <= 1 {
		copy(out, vals)
		return out
	}
	half := window / 2
	for i := 0; i < n; i++ {
		lo := i - half
		if lo < 0 {
			lo = 0
		}
		hi := i + half
		if hi >= n {
			hi = n - 1
		}
		var sum float64
		for j := lo; j <= hi; j++ {
			sum += vals[j]
		}
		out[i] = sum / float64(hi-lo+1)
	}
	return out
}

// pickBestHighlightWindow picks the single strongest 15-second moment using
// sustained visual motion + audio energy, and (when engagement buckets exist)
// fuses lag-aligned (t+10s) tip/chat/goal spikes per arXiv:2407.12002.
func pickBestHighlightWindow(motionMap, audioMap map[int]float64, durationSec float64) (highlightPeak, bool) {
	return pickBestHighlightWindowWithEngagement(motionMap, audioMap, nil, durationSec)
}

func pickBestHighlightWindowWithEngagement(motionMap, audioMap map[int]float64, buckets []database.EngagementBucket, durationSec float64) (highlightPeak, bool) {
	return pickBestHighlightWindowFull(frameQualityStats{Motion: motionMap}, audioMap, buckets, durationSec)
}

// highlightTimeline is the normalized, smoothed per-second score timeline
// shared by the single-peak picker and the top-N non-overlapping moment picker.
type highlightTimeline struct {
	dur            int
	startBound     int
	endBound       int
	quality        frameQualityStats
	motion         []float64
	audio          []float64
	audioFlux      []float64
	smoothed       []float64
	normMotion     []float64
	normAudio      []float64
	normFlux       []float64
	normTips       []float64
	normChat       []float64
	normViewer     []float64
	hasMotion      bool
	hasAudio       bool
	hasFlux        bool
	hasEngagement  bool
	hasViewerSpike bool
	lagSec         int
	buckets        []database.EngagementBucket
}

func buildHighlightTimeline(quality frameQualityStats, audioMap map[int]float64, buckets []database.EngagementBucket, durationSec float64) (*highlightTimeline, bool) {
	return buildHighlightTimelineFull(quality, audioSetFromEnergy(audioMap), buckets, durationSec)
}

func engagementBucketSignals(b database.EngagementBucket) (tipVal, chatVal float64) {
	if b.TipTokens > 0 {
		tipVal = math.Log1p(float64(b.TipTokens)) * 40.0 * (1.0 + 0.8*float64(b.UniqueTippers))
	}
	if b.GoalHit {
		tipVal += 500.0
	}
	chatVal = float64(b.UniqueChatters) + 0.5*float64(b.MsgCount) + 0.6*float64(b.EmojiCount) + 0.8*float64(b.HypeScore)
	return tipVal, chatVal
}

func buildHighlightTimelineFull(quality frameQualityStats, audioSet audioFeatureSet, buckets []database.EngagementBucket, durationSec float64) (*highlightTimeline, bool) {
	motionMap := quality.Motion
	dur := int(math.Floor(durationSec))
	if dur < highlightMinVideoSec {
		return nil, false
	}
	startBound := highlightEdgeMarginSec
	endBound := dur - highlightEdgeMarginSec
	if endBound <= startBound+highlightDurationSec {
		return nil, false
	}

	motion := make([]float64, dur)
	audio := make([]float64, dur)
	audioFlux := make([]float64, dur)
	tips := make([]float64, dur)
	chat := make([]float64, dur)
	viewerSpike := make([]float64, dur)
	hasAudio := false
	hasFlux := false
	hasEngagement := false
	hasViewerSpike := false

	for i := 0; i < dur; i++ {
		motion[i] = motionMap[i]
		if v, ok := audioSet.Energy[i]; ok && v > 0 {
			audio[i] = v
			hasAudio = true
		}
		if v, ok := audioSet.Flux[i]; ok && v > 0 {
			audioFlux[i] = v
			hasFlux = true
		}
	}

	// Prepare per-bucket engagement values first so reaction-lag estimation can
	// align them with audio-visual activity before baking them into the timeline.
	tipVals := make([]float64, len(buckets))
	chatVals := make([]float64, len(buckets))
	viewerDeltas := make([]float64, len(buckets))
	prevViewers := 0
	for i, b := range buckets {
		tv, cv := engagementBucketSignals(b)
		tipVals[i] = tv
		chatVals[i] = cv
		if tv > 0 || cv > 0 {
			hasEngagement = true
		}
		if b.ViewerCount > 0 {
			if prevViewers > 0 && b.ViewerCount > prevViewers {
				base := float64(prevViewers)
				if base < 50 {
					base = 50
				}
				viewerDeltas[i] = float64(b.ViewerCount-prevViewers) / base
				hasViewerSpike = true
			}
			prevViewers = b.ViewerCount
		}
	}

	normMotion := robustNormalize(motion)
	normAudio := robustNormalize(audio)
	normFlux := robustNormalize(audioFlux)

	// Estimate reaction lag from AV peaks; default 10s when signals are weak.
	av := make([]float64, dur)
	for i := 0; i < dur; i++ {
		av[i] = math.Max(normMotion[i], normAudio[i])
	}
	lagSec := estimateReactionLag(buckets, tipVals, chatVals, viewerDeltas, av, dur)

	for i, b := range buckets {
		evStart := b.T - lagSec
		if evStart < 0 {
			evStart = 0
		}
		evEnd := evStart + 10
		if evEnd > dur {
			evEnd = dur
		}
		tipVal := tipVals[i]
		chatVal := chatVals[i]
		deltaV := viewerDeltas[i]
		for s := evStart; s < evEnd; s++ {
			if tipVal > tips[s] {
				tips[s] = tipVal
			}
			if chatVal > chat[s] {
				chat[s] = chatVal
			}
			if deltaV > viewerSpike[s] {
				viewerSpike[s] = deltaV
			}
		}
	}

	normTips := robustNormalize(tips)
	normChat := robustNormalize(chat)
	normViewerSpike := robustNormalize(viewerSpike)
	audioComposite := make([]float64, dur)
	for i := 0; i < dur; i++ {
		if hasFlux {
			audioComposite[i] = 0.72*normAudio[i] + 0.28*normFlux[i]
		} else {
			audioComposite[i] = normAudio[i]
		}
	}

	combined := make([]float64, dur)
	for i := 0; i < dur; i++ {
		if hasEngagement {
			if hasViewerSpike {
				combined[i] = 0.40*normTips[i] + 0.22*normChat[i] + 0.13*normViewerSpike[i] + 0.13*audioComposite[i] + 0.12*normMotion[i]
			} else {
				combined[i] = 0.45*normTips[i] + 0.25*normChat[i] + 0.15*audioComposite[i] + 0.15*normMotion[i]
			}
		} else if hasViewerSpike {
			if hasAudio || hasFlux {
				combined[i] = 0.30*normViewerSpike[i] + 0.45*normMotion[i] + 0.25*audioComposite[i]
			} else {
				combined[i] = 0.35*normViewerSpike[i] + 0.65*normMotion[i]
			}
		} else if hasAudio || hasFlux {
			combined[i] = 0.65*normMotion[i] + 0.35*audioComposite[i]
		} else {
			combined[i] = normMotion[i]
		}
		// Multi-signal combo bonus: reward moments where 2+ independent signals
		// peak simultaneously (e.g. tip + hype + motion/audio).
		activeSignals := 0
		if normTips[i] >= 0.4 {
			activeSignals++
		}
		if normChat[i] >= 0.4 {
			activeSignals++
		}
		if normViewerSpike[i] >= 0.4 {
			activeSignals++
		}
		if audioComposite[i] >= 0.4 || normMotion[i] >= 0.4 {
			activeSignals++
		}
		if activeSignals >= 3 {
			combined[i] *= 1.4
		} else if activeSignals == 2 {
			combined[i] *= 1.25
		}
		// Penalize black, frozen (AFK/BRB), or pitch-dark seconds.
		if quality.BadSec[i] {
			combined[i] *= 0.05
		} else if y, ok := quality.YAVG[i]; ok && y < highlightDarkYAVG {
			combined[i] *= 0.35
		}
	}

	return &highlightTimeline{
		dur:            dur,
		startBound:     startBound,
		endBound:       endBound,
		quality:        quality,
		motion:         motion,
		audio:          audio,
		audioFlux:      audioFlux,
		smoothed:       rollingAverage(combined, highlightSmoothWindowSec),
		normMotion:     normMotion,
		normAudio:      audioComposite,
		normFlux:       normFlux,
		normTips:       normTips,
		normChat:       normChat,
		normViewer:     normViewerSpike,
		hasMotion:      len(motionMap) > 0,
		hasAudio:       hasAudio,
		hasFlux:        hasFlux,
		hasEngagement:  hasEngagement,
		hasViewerSpike: hasViewerSpike,
		lagSec:         lagSec,
		buckets:        buckets,
	}, true
}

func (tl *highlightTimeline) peakAtIndex(bestIdx int) highlightPeak {
	// Dynamic pre-roll: snap clip start to the lowest-motion onset second in
	// [bestIdx-10 .. bestIdx-2] so the clip starts right before action builds.
	start := bestIdx - highlightPreRollSec
	if tl.hasMotion {
		loPre := bestIdx - 10
		if loPre < 0 {
			loPre = 0
		}
		hiPre := bestIdx - 2
		if hiPre > loPre {
			minM := math.MaxFloat64
			for s := loPre; s <= hiPre; s++ {
				if !tl.quality.BadSec[s] && tl.motion[s] < minM {
					minM = tl.motion[s]
					start = s
				}
			}
		}
	}
	if start < 0 {
		start = 0
	}
	if start+highlightDurationSec > tl.dur {
		start = tl.dur - highlightDurationSec
	}

	reason := "motion"
	if tl.hasEngagement && tl.normTips[bestIdx] >= 0.4 && tl.normTips[bestIdx] >= tl.normChat[bestIdx] {
		reason = "tip_spike"
	} else if tl.hasEngagement && tl.normChat[bestIdx] >= 0.4 {
		reason = "chat_burst"
		for _, b := range tl.buckets {
			if b.T >= bestIdx && b.T <= bestIdx+20 && (b.HypeScore >= 5 || b.EmojiCount >= 5) {
				reason = "hype_burst"
				break
			}
		}
	} else if tl.hasViewerSpike && tl.normViewer[bestIdx] >= 0.4 {
		reason = "viewer_spike"
	} else if (tl.hasAudio || tl.hasFlux) && tl.normAudio[bestIdx] > tl.normMotion[bestIdx] {
		reason = "audio"
	}
	duration := tl.durationAtIndex(bestIdx, start)
	if duration <= 0 {
		duration = highlightDurationSec
	}
	features := tl.featuresAt(start, duration, bestIdx)
	heuristic := math.Round(tl.smoothed[bestIdx]*1000) / 1000
	finalScore, version := scoreMomentCandidate(features, heuristic)
	return highlightPeak{
		StartSec:       start,
		DurationSec:    duration,
		Score:          finalScore,
		HeuristicScore: heuristic,
		ModelVersion:   version,
		Reason:         reason,
		Features:       features,
	}
}

// momentCandidateDraft is the processnode-side form of a
// public.moment_candidates row before recording/performer identity is attached.
type momentCandidateDraft struct {
	StartSec       int
	DurationSec    int
	Features       map[string]float64
	HeuristicScore float64
	ModelScore     float64
	ModelVersion   string
	Selected       bool
	Reason         string
}

type momentSelection struct {
	Peaks      []highlightPeak
	Candidates []momentCandidateDraft
}

// pickTopHighlightWindowsFull returns up to limit non-overlapping highlight
// moments ordered by score (best first). The first entry is identical to the
// legacy single-peak picker; weaker detached peaks below a relative threshold
// are omitted so a mostly-static recording does not get filler clips.
func pickTopHighlightWindowsFull(quality frameQualityStats, audioMap map[int]float64, buckets []database.EngagementBucket, durationSec float64, limit int) []highlightPeak {
	return selectMomentWindowsFull(quality, audioSetFromEnergy(audioMap), buckets, durationSec, limit).Peaks
}

func selectMomentWindowsFull(quality frameQualityStats, audioSet audioFeatureSet, buckets []database.EngagementBucket, durationSec float64, limit int) momentSelection {
	if limit <= 0 {
		limit = 1
	}
	tl, ok := buildHighlightTimelineFull(quality, audioSet, buckets, durationSec)
	if !ok {
		return momentSelection{}
	}

	maxIdx := tl.endBound - highlightDurationSec
	maxScore := -1.0
	for i := tl.startBound; i <= maxIdx; i++ {
		if tl.smoothed[i] > maxScore {
			maxScore = tl.smoothed[i]
		}
	}
	if maxScore <= 0 {
		// Flat/static video: still pick the midpoint so we never silently skip valid media.
		mid := (tl.startBound + tl.endBound - highlightDurationSec) / 2
		peak := tl.peakAtIndex(mid)
		peak.Score = 0.1
		peak.HeuristicScore = 0.1
		peak.ModelVersion = "heuristic"
		return momentSelection{
			Peaks: []highlightPeak{peak},
			Candidates: []momentCandidateDraft{{
				StartSec: peak.StartSec, DurationSec: peak.DurationSec, Features: peak.Features,
				HeuristicScore: peak.HeuristicScore, ModelScore: peak.Score,
				ModelVersion: peak.ModelVersion, Selected: true, Reason: peak.Reason,
			}},
		}
	}

	type scoredCandidate struct {
		peak highlightPeak
		idx  int
	}
	threshold := maxScore * highlightMomentMinScoreFrac
	scored := make([]scoredCandidate, 0, maxIdx-tl.startBound+1)
	for i := tl.startBound; i <= maxIdx; i++ {
		if tl.smoothed[i] <= 0 || tl.smoothed[i] < threshold {
			continue
		}
		scored = append(scored, scoredCandidate{peak: tl.peakAtIndex(i), idx: i})
	}
	if len(scored) == 0 {
		bestIdx := tl.startBound
		for i := tl.startBound; i <= maxIdx; i++ {
			if tl.smoothed[i] > tl.smoothed[bestIdx] {
				bestIdx = i
			}
		}
		peak := tl.peakAtIndex(bestIdx)
		return momentSelection{
			Peaks: []highlightPeak{peak},
			Candidates: []momentCandidateDraft{{
				StartSec: peak.StartSec, DurationSec: peak.DurationSec, Features: peak.Features,
				HeuristicScore: peak.HeuristicScore, ModelScore: peak.Score,
				ModelVersion: peak.ModelVersion, Selected: true, Reason: peak.Reason,
			}},
		}
	}
	sort.SliceStable(scored, func(i, j int) bool {
		if scored[i].peak.Score == scored[j].peak.Score {
			return scored[i].peak.StartSec < scored[j].peak.StartSec
		}
		return scored[i].peak.Score > scored[j].peak.Score
	})

	selected := make([]highlightPeak, 0, limit)
	intervals := make([][2]int, 0, limit)
	for _, cand := range scored {
		if len(selected) >= limit {
			break
		}
		peak := cand.peak
		end := peak.StartSec + peak.DurationSec
		overlaps := false
		sameReasonTooClose := false
		for i, iv := range intervals {
			if peak.StartSec < iv[1] && end > iv[0] {
				overlaps = true
				break
			}
			// Temporal diversity: avoid selecting two same-reason moments within
			// 45s even when their windows do not strictly overlap.
			if selected[i].Reason == peak.Reason {
				delta := selected[i].StartSec - peak.StartSec
				if delta < 0 {
					delta = -delta
				}
				if delta < 45 {
					sameReasonTooClose = true
					break
				}
			}
		}
		if overlaps || sameReasonTooClose {
			continue
		}
		selected = append(selected, peak)
		intervals = append(intervals, [2]int{peak.StartSec, end})
	}
	if len(selected) == 0 {
		selected = append(selected, scored[0].peak)
	}

	selectedStarts := make(map[int]bool, len(selected))
	for _, p := range selected {
		selectedStarts[p.StartSec] = true
	}
	drafts := make([]momentCandidateDraft, 0, minInt(len(scored), 60))
	addDraft := func(p highlightPeak, selected bool) {
		d := p.DurationSec
		if d <= 0 {
			d = highlightDurationSec
		}
		drafts = append(drafts, momentCandidateDraft{
			StartSec:       p.StartSec,
			DurationSec:    d,
			Features:       p.Features,
			HeuristicScore: p.HeuristicScore,
			ModelScore:     p.Score,
			ModelVersion:   p.ModelVersion,
			Selected:       selected,
			Reason:         p.Reason,
		})
	}
	for _, p := range selected {
		addDraft(p, true)
	}
	for _, c := range scored {
		if len(drafts) >= 60 {
			break
		}
		if selectedStarts[c.peak.StartSec] {
			continue
		}
		addDraft(c.peak, false)
	}
	return momentSelection{Peaks: selected, Candidates: drafts}
}

func pickBestHighlightWindowFull(quality frameQualityStats, audioMap map[int]float64, buckets []database.EngagementBucket, durationSec float64) (highlightPeak, bool) {
	peaks := pickTopHighlightWindowsFull(quality, audioMap, buckets, durationSec, 1)
	if len(peaks) == 0 {
		return highlightPeak{}, false
	}
	return peaks[0], true
}

func analyzeMotionScore(ctx context.Context, videoPath string) (frameQualityStats, error) {
	// -skip_frame nokey decodes only keyframes instead of every frame on long
	// 1080p60 recordings, keeping highlight analysis well inside highlightBudget.
	cmd := config.FFmpegCommandContext(ctx,
		"-hide_banner", "-nostats",
		"-skip_frame", "nokey",
		"-i", videoPath,
		"-vf", "scale=160:90,fps=1,blackdetect=d=1.0:pix_th=0.10,freezedetect=n=0.003:d=3,signalstats,select='gte(scene,0)',metadata=print",
		"-an",
		"-f", "null", "-",
	)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return frameQualityStats{}, fmt.Errorf("%w: %v", ctx.Err(), err)
		}
		tail := strings.TrimSpace(stderr.String())
		if len(tail) > 240 {
			tail = tail[len(tail)-240:]
		}
		if tail != "" {
			return frameQualityStats{}, fmt.Errorf("%w: %s", err, tail)
		}
		return frameQualityStats{}, err
	}
	return parseFrameQuality(stderr.String()), nil
}

func hasAudioStream(ctx context.Context, videoPath string) bool {
	cmd := config.FFprobeCommandContext(ctx,
		"-v", "error",
		"-select_streams", "a:0",
		"-show_entries", "stream=codec_type",
		"-of", "csv=p=0",
		videoPath,
	)
	out, err := cmd.Output()
	if err != nil {
		return true // fail open: let ffmpeg attempt audio analysis
	}
	return strings.Contains(strings.ToLower(string(out)), "audio")
}

func analyzeAudioScore(ctx context.Context, videoPath string) map[int]float64 {
	return analyzeAudioFeatures(ctx, videoPath).Energy
}

// analyzeAudioFeatures runs one FFmpeg pass to extract RMS loudness (each
// ~1s window) plus spectral flux/centroid/entropy/flatness. A muted or missing
// audio stream returns an empty set so the caller falls back to motion-only.
func analyzeAudioFeatures(ctx context.Context, videoPath string) audioFeatureSet {
	if !hasAudioStream(ctx, videoPath) {
		return audioFeatureSet{}
	}
	cmd := config.FFmpegCommandContext(ctx,
		"-hide_banner", "-nostats",
		"-i", videoPath,
		"-vn",
		"-af", "asetnsamples=48000,astats=metadata=1:reset=1,aspectralstats=win_size=48000,ametadata=print",
		"-f", "null", "-",
	)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return audioFeatureSet{} // muted/missing audio: caller falls back to motion-only
	}
	return parseAudioFeatures(stderr.String())
}

// cutHighlightClip encodes a single 15s HD MP4 clip under 20 MB (with an
// automatic 480p CRF 28 retry if the 720p encode exceeds 20 MB) plus a JPEG poster.
func cutHighlightClip(ctx context.Context, videoPath string, startSec int, outMP4, outJPG string) (int64, error) {
	return cutClip(ctx, videoPath, float64(startSec), float64(highlightDurationSec), outMP4, outJPG)
}

// cutHighlightClipDuration is cutHighlightClip with a model-selected action
// envelope duration (12-20s, default 15s).
func cutHighlightClipDuration(ctx context.Context, videoPath string, startSec, durationSec int, outMP4, outJPG string) (int64, error) {
	if durationSec <= 0 {
		durationSec = highlightDurationSec
	}
	return cutClip(ctx, videoPath, float64(startSec), float64(durationSec), outMP4, outJPG)
}

// uploadHighlightMirrors uploads the clip in parallel to the 4 free, no-card
// direct-file hosts (Catbox, MewPocket clips album, FileDitch, AnonDrop), each
// bounded by highlightHostTimeout so no stalled host can hang the processor.
// Buzzheavier is intentionally excluded: its uploader returns an HTML landing
// page (403 to range probes), not a playable direct media URL.
func uploadHighlightMirrors(ctx context.Context, clipPath string) (primary string, mirrors map[string]string) {
	mirrors = make(map[string]string)
	var mu sync.Mutex
	var wg sync.WaitGroup

	record := func(host, link string) {
		link = strings.TrimSpace(link)
		if link == "" {
			return
		}
		mu.Lock()
		mirrors[host] = link
		mu.Unlock()
	}

	// Helper runs a blocking uploader with a hard per-host timeout so stalled
	// clients (MewPocket Timeout:0, FileDitch 120m) never hang the processor.
	runWithTimeout := func(host string, fn func() (string, error)) {
		defer wg.Done()
		type result struct {
			link string
			err  error
		}
		ch := make(chan result, 1)
		go func() {
			link, err := fn()
			ch <- result{link: link, err: err}
		}()
		select {
		case res := <-ch:
			if res.err == nil && res.link != "" {
				record(host, res.link)
			}
		case <-time.After(highlightHostTimeout):
		case <-ctx.Done():
		}
	}

	// 1. Catbox.moe (permanent direct MP4)
	wg.Add(1)
	go runWithTimeout("Catbox", func() (string, error) {
		return uploader.NewCatboxUploader().Upload(clipPath)
	})

	// 2. MewPocket dedicated "clips" album (matched by .highlight.mp4 suffix)
	wg.Add(1)
	go runWithTimeout("MewPocket", func() (string, error) {
		return uploader.NewMewPocketUploader().Upload(clipPath)
	})

	// 3. FileDitch (direct fallback mirror; 45-day untouched reclaim).
	// Skips for 30m after a Cloudflare WAF 403 block to avoid hammering.
	if !isFileDitchCoolingDown(time.Now()) {
		wg.Add(1)
		go runWithTimeout("FileDitch", func() (string, error) {
			link, err := uploader.NewFileDitchUploader().Upload(clipPath)
			if err != nil {
				msg := strings.ToLower(err.Error())
				if strings.Contains(msg, "cloudflare waf") || strings.Contains(msg, "http 403") {
					tripFileDitchWAFCooldown(time.Now())
				}
			}
			return link, err
		})
	}

	// 4. AnonDrop (resolve ?download=true URL at upload time)
	wg.Add(1)
	go runWithTimeout("AnonDrop", func() (string, error) {
		pageLink, err := uploader.NewAnonDropUploader().Upload(clipPath)
		if err != nil || pageLink == "" {
			return "", err
		}
		rctx, rcancel := context.WithTimeout(ctx, 15*time.Second)
		defer rcancel()
		resClient := &http.Client{Timeout: 15 * time.Second}
		direct, _, rerr := uploader.ResolveAnonDropDirectURL(rctx, resClient, pageLink)
		if rerr != nil {
			return "", rerr
		}
		return direct, nil
	})

	wg.Wait()

	for _, host := range []string{"MewPocket", "Catbox", "AnonDrop", "FileDitch"} {
		if link := mirrors[host]; link != "" {
			return link, mirrors
		}
	}
	return "", mirrors
}

// persistAutoMomentClips stores additional non-overlapping auto_moment clips
// for a recording. Rows are created in "queued" status; worker.go then enqueues
// clip_jobs once the recording's playback links have been saved. Existing auto
// clips for the same recording are skipped (idempotent across retries/backfill).
func persistAutoMomentClips(
	client *database.Client,
	job *database.ProcessingJob,
	recordingID string,
	peaks []highlightPeak,
	logf, warnf func(string, ...any),
) {
	if len(peaks) == 0 || recordingID == "" {
		return
	}
	existing, err := client.ListClipsByRecording(recordingID)
	if err != nil {
		// Migration 036 may not be deployed yet; stay non-fatal.
		warnf("highlights: clip list unavailable for %s (auto moments skipped): %v", job.Filename, err)
		return
	}
	var existingStarts []float64
	for _, c := range existing {
		if c.Kind == "auto_highlight" || c.Kind == "auto_moment" {
			existingStarts = append(existingStarts, c.StartSec)
		}
	}
	saved := 0
	for _, p := range peaks {
		start := float64(p.StartSec)
		duration := p.DurationSec
		if duration <= 0 {
			duration = highlightDurationSec
		}
		dup := false
		for _, prev := range existingStarts {
			if math.Abs(prev-start) < 2.5 {
				dup = true
				break
			}
		}
		if dup {
			continue
		}
		if _, cerr := client.SaveClip(database.Clip{
			PerformerUsername: job.Username,
			RecordingID:       recordingID,
			Kind:              "auto_moment",
			Source:            "auto",
			StartSec:          start,
			DurationSec:       float64(duration),
			Score:             p.Score,
			HeuristicScore:    p.HeuristicScore,
			ModelVersion:      p.ModelVersion,
			FeatureJSON:       p.Features,
			Reason:            p.Reason,
			Status:            "queued",
		}); cerr != nil {
			warnf("highlights: auto moment save failed for %s at %ds: %v", job.Filename, p.StartSec, cerr)
			continue
		}
		existingStarts = append(existingStarts, start)
		saved++
	}
	if saved > 0 {
		logf("highlights: queued %d auto moment(s) for %s", saved, job.Username)
	}
}

// maybeGeneratePerformerHighlight is the non-fatal hook called after remux in
// worker.go. It runs under a hard 90-second budget and always cleans up temp files.
func maybeGeneratePerformerHighlight(
	parentCtx context.Context,
	client *database.Client,
	job *database.ProcessingJob,
	recordingID string,
	videoPath string,
	durationSec float64,
	recordingStart time.Time,
	fallbackThumbURL string,
	logf, warnf func(string, ...any),
) {
	if !highlightsEnabled() || client == nil || job == nil || job.Username == "" {
		return
	}
	if durationSec < highlightMinVideoSec {
		return
	}
	// Each phase gets its own budget. A single shared 90s context previously
	// meant a long recording's motion/audio analysis left too little time for
	// the encode and uploads, so healthy moments failed with "context deadline
	// exceeded" or "all clip hosts failed".
	analysisCtx, acancel := context.WithTimeout(parentCtx, highlightAnalysisBudget)
	quality, err := analyzeMotionScore(analysisCtx, videoPath)
	if err != nil {
		acancel()
		warnf("highlights: motion analysis skipped for %s: %v", job.Filename, err)
		return
	}
	audio := analyzeAudioFeatures(analysisCtx, videoPath)
	acancel()
	buckets, _ := client.GetEngagementForRecording(job.Filename, job.Username, recordingStart, durationSec)
	selection := selectMomentWindowsFull(quality, audio, buckets, durationSec, highlightMomentsPerRecord)
	peaks := selection.Peaks
	if len(peaks) == 0 {
		return
	}
	persistMomentCandidates(client, recordingID, job.Username, selection, logf, warnf)
	peak := peaks[0]

	existing, _ := client.GetPerformerHighlight(job.Username)
	now := time.Now().UTC()
	replace := shouldReplaceHighlight(existing, peak.Score, now)
	if !replace && existing != nil {
		stats, serr := client.GetPerformerClipStats(job.Username)
		if serr == nil {
			replace = shouldReplaceHighlightWithBandit(existing, peak.Score, stats, now)
		}
	}
	if existing != nil && existing.ClipURL != "" && !replace {
		pctx, pcancel := context.WithTimeout(parentCtx, 10*time.Second)
		changed, dead := pruneDeadHighlightMirrors(pctx, &http.Client{Timeout: 8 * time.Second}, existing)
		pcancel()
		if changed && !dead {
			_ = client.UpsertPerformerHighlight(*existing)
			logf("highlights: pruned dead mirror(s) for %s (%d remaining)", job.Username, len(existing.ClipMirrors))
		}
		if dead && !existing.Locked {
			// Never leave an unplayable spotlight on the site while the fresh
			// cut is being generated; if cutting fails the fanout will fall
			// back to the newest recording's thumbnail until a later recording
			// produces a working clip.
			if derr := client.DeletePerformerHighlight(job.Username); derr != nil {
				warnf("highlights: failed to remove all-dead spotlight for %s: %v", job.Username, derr)
			} else {
				logf("highlights: removed all-dead spotlight for %s", job.Username)
			}
		}
		if !dead || existing.Locked {
			// The spotlight is kept, but this recording's strongest moments
			// still belong in the performer's clips gallery.
			persistAutoMomentClips(client, job, recordingID, peaks, logf, warnf)
			logf("highlights: keeping existing clip for %s (new=%.3f, current=%.3f, locked=%v)",
				job.Username, peak.Score, existing.Score, existing.Locked)
			return
		}
		warnf("highlights: all mirrors dead for %s - re-cutting fresh highlight", job.Username)
	}

	// Additional non-overlapping moments are queued as clip_jobs. Worker.go
	// enqueues them immediately after the recording's playback links have been
	// persisted (and cmd/backfillclips queues them for existing recordings).
	persistAutoMomentClips(client, job, recordingID, peaks[1:], logf, warnf)

	// Record a clip row first so failures can be retried by cmd/clipworker.
	// If the clips migration is not deployed yet this is non-fatal: the old
	// performer_highlights flow below still runs.
	clipDuration := peak.DurationSec
	if clipDuration <= 0 {
		clipDuration = highlightDurationSec
	}
	var clipRow *database.Clip
	if saved, cerr := client.SaveClip(database.Clip{
		PerformerUsername: job.Username,
		RecordingID:       recordingID,
		Kind:              "auto_highlight",
		Source:            "auto",
		StartSec:          float64(peak.StartSec),
		DurationSec:       float64(clipDuration),
		Score:             peak.Score,
		HeuristicScore:    peak.HeuristicScore,
		ModelVersion:      peak.ModelVersion,
		FeatureJSON:       peak.Features,
		Reason:            peak.Reason,
		Status:            "processing",
	}); cerr != nil {
		warnf("highlights: clip row save failed for %s: %v", job.Filename, cerr)
	} else {
		clipRow = saved
	}
	failClipAndQueueRetry := func(clipErr error) {
		if clipRow == nil || clipRow.ID == "" {
			return
		}
		_ = client.UpdateClip(clipRow.ID, map[string]any{
			"status": "failed",
			"error":  clipErr.Error(),
		})
		if jerr := client.EnqueueClipJob(clipRow.ID, time.Now().UTC().Add(2*time.Minute)); jerr != nil {
			warnf("highlights: clip job enqueue failed for %s: %v", job.Filename, jerr)
		}
	}

	// Suffix ".highlight.mp4" routes MewPocket uploads to the isolated "clips" album.
	base := strings.TrimSuffix(filepath.Base(videoPath), filepath.Ext(videoPath))
	outMP4 := filepath.Join(filepath.Dir(videoPath), base+".highlight.mp4")
	outJPG := filepath.Join(filepath.Dir(videoPath), base+".highlight.jpg")
	cleanupTemp := func(p string) {
		for i := 0; i < 4; i++ {
			if err := os.Remove(p); err == nil || os.IsNotExist(err) {
				return
			}
			time.Sleep(time.Duration(100*(i+1)) * time.Millisecond)
		}
	}
	defer cleanupTemp(outMP4)
	defer cleanupTemp(outJPG)

	cutCtx, ccancel := context.WithTimeout(parentCtx, highlightCutBudget)
	sizeBytes, err := cutHighlightClipDuration(cutCtx, videoPath, peak.StartSec, clipDuration, outMP4, outJPG)
	ccancel()
	if err != nil {
		failClipAndQueueRetry(err)
		warnf("highlights: clip cut failed for %s: %v", job.Filename, err)
		return
	}

	// Note: uploaders run with a 45s per-host deadline and log failures only
	// when all 4 hosts fail.
	uploadCtx, ucancel := context.WithTimeout(parentCtx, highlightUploadBudget)
	primaryURL, mirrors := uploadHighlightMirrors(uploadCtx, outMP4)
	ucancel()
	if primaryURL == "" {
		failClipAndQueueRetry(fmt.Errorf("all clip hosts failed"))
		warnf("highlights: all 4 clip hosts failed for %s (MewPocket/Catbox/AnonDrop/FileDitch)", job.Filename)
		return
	}

	posterCtx, postercancel := context.WithTimeout(parentCtx, highlightUploadBudget)
	thumbURL := uploadClipPoster(posterCtx, outJPG)
	postercancel()
	if thumbURL == "" {
		thumbURL = strings.TrimSpace(fallbackThumbURL)
	}

	if clipRow != nil && clipRow.ID != "" {
		if uerr := client.UpdateClip(clipRow.ID, map[string]any{
			"status":       "ready",
			"clip_url":     primaryURL,
			"clip_mirrors": mirrors,
			"thumb_url":    thumbURL,
			"size_bytes":   sizeBytes,
			"error":        nil,
		}); uerr != nil {
			warnf("highlights: clip row ready update failed for %s: %v", job.Filename, uerr)
		}
	}

	row := database.PerformerHighlight{
		PerformerUsername: job.Username,
		RecordingID:       recordingID,
		StartSec:          peak.StartSec,
		DurationSec:       clipDuration,
		Score:             peak.Score,
		Reason:            peak.Reason,
		ClipURL:           primaryURL,
		ClipMirrors:       mirrors,
		ThumbURL:          thumbURL,
		SizeBytes:         sizeBytes,
		UpdatedAt:         time.Now().UTC(),
	}
	if err := client.UpsertPerformerHighlight(row); err != nil {
		warnf("highlights: save failed for %s: %v", job.Filename, err)
		return
	}
	logf("highlights: saved 15s clip for %s at %ds (score=%.3f, reason=%s, %.1f MB, %d hosts)",
		job.Username, peak.StartSec, peak.Score, peak.Reason, float64(sizeBytes)/(1<<20), len(mirrors))
}
