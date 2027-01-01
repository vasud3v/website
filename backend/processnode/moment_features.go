package processnode

import (
	"math"

	"github.com/teacat/chaturbate-dvr/database"
)

// robustNormalize maps a per-second raw series to roughly [0,1] using the
// median/MAD baseline (winsorized z-score). Unlike min/max normalization a
// single whale tip or scene cut cannot squash every other moment; when MAD is
// zero (very sparse activations) it falls back to mean/std.
func robustNormalize(vals []float64) []float64 {
	n := len(vals)
	out := make([]float64, n)
	if n == 0 {
		return out
	}
	sorted := append([]float64(nil), vals...)
	for i := 1; i < len(sorted); i++ {
		v := sorted[i]
		j := i - 1
		for j >= 0 && sorted[j] > v {
			sorted[j+1] = sorted[j]
			j--
		}
		sorted[j+1] = v
	}
	median := sorted[n/2]
	if n%2 == 0 {
		median = (sorted[n/2-1] + sorted[n/2]) / 2
	}
	devs := make([]float64, n)
	for i, v := range vals {
		devs[i] = math.Abs(v - median)
	}
	for i := 1; i < len(devs); i++ {
		v := devs[i]
		j := i - 1
		for j >= 0 && devs[j] > v {
			devs[j+1] = devs[j]
			j--
		}
		devs[j+1] = v
	}
	mad := devs[n/2]
	if n%2 == 0 {
		mad = (devs[n/2-1] + devs[n/2]) / 2
	}
	scale := 1.4826 * mad
	if scale < 1e-6 {
		// Sparse/bursty series: fall back to standard deviation (same shape
		// as the legacy normalizer) so isolated peaks still register.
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
		scale = math.Sqrt(sq / float64(n))
		if scale < 1e-6 {
			return out
		}
		median = mean
	}
	for i, v := range vals {
		z := (v - median) / scale
		if z <= 0 {
			continue
		}
		if z > 5 {
			z = 5
		}
		out[i] = z / 5.0
	}
	return out
}

// estimateReactionLag finds the backwards shift (seconds) that best aligns
// engagement bucket spikes with audio-visual activity. Real chat/tip reaction
// lag varies by room; 10s is the conservative prior when correlation is flat
// or AV analysis is unavailable.
func estimateReactionLag(
	buckets []database.EngagementBucket,
	tipVals, chatVals, viewerDeltas []float64,
	av []float64,
	dur int,
) int {
	const (
		defaultLag = 10
		maxLag     = 20
		window     = 10
	)
	if len(buckets) == 0 || len(av) == 0 || dur <= 0 {
		return defaultLag
	}
	hasAV := false
	for _, v := range av {
		if v > 0.05 {
			hasAV = true
			break
		}
	}
	if !hasAV {
		return defaultLag
	}
	corrAt := func(lag int) float64 {
		shifted := make([]float64, dur)
		for i, b := range buckets {
			var ev float64
			if i < len(tipVals) {
				ev += tipVals[i]
			}
			if i < len(chatVals) {
				ev += chatVals[i]
			}
			if i < len(viewerDeltas) {
				ev += viewerDeltas[i] * 100.0
			}
			if ev <= 0 {
				continue
			}
			start := b.T - lag
			if start < 0 {
				start = 0
			}
			end := start + window
			if end > dur {
				end = dur
			}
			for s := start; s < end; s++ {
				if ev > shifted[s] {
					shifted[s] = ev
				}
			}
		}
		var dot, na, nb float64
		for i := 0; i < dur; i++ {
			dot += shifted[i] * av[i]
			na += shifted[i] * shifted[i]
			nb += av[i] * av[i]
		}
		if na <= 0 || nb <= 0 {
			return 0
		}
		return dot / math.Sqrt(na*nb)
	}
	bestLag := defaultLag
	best := corrAt(defaultLag)
	for lag := 1; lag <= maxLag; lag++ {
		if lag == defaultLag {
			continue
		}
		c := corrAt(lag)
		if c > best+1e-6 {
			best = c
			bestLag = lag
		}
	}
	return bestLag
}

// durationAtIndex estimates a clip duration from the local action envelope:
// keep extending while the smoothed score stays within 35% of the peak, with
// a 12-20s safety envelope around the legacy 15s clip length.
func (tl *highlightTimeline) durationAtIndex(bestIdx, start int) int {
	dur := highlightDurationSec
	if bestIdx < 0 || bestIdx >= tl.dur || tl.dur <= 0 {
		return dur
	}
	peak := tl.smoothed[bestIdx]
	if peak <= 0 {
		return dur
	}
	end := bestIdx
	limit := bestIdx + 20
	if limit >= tl.dur {
		limit = tl.dur - 1
	}
	for i := bestIdx + 1; i <= limit; i++ {
		if tl.smoothed[i] >= 0.35*peak && !tl.quality.BadSec[i] {
			end = i
		} else if i-end >= 3 {
			break
		}
	}
	d := end - start + 2
	if d < 12 {
		d = 12
	}
	if d > 20 {
		d = 20
	}
	if start < 0 {
		start = 0
	}
	if start+d > tl.dur {
		d = tl.dur - start
	}
	if d <= 0 {
		return dur
	}
	return d
}

func windowStat(vals []float64, start, end int) (mean, max float64) {
	if start < 0 {
		start = 0
	}
	if end > len(vals) {
		end = len(vals)
	}
	if end <= start {
		return 0, 0
	}
	for i := start; i < end; i++ {
		v := vals[i]
		mean += v
		if v > max {
			max = v
		}
	}
	mean /= float64(end - start)
	return mean, max
}

func blendMaxMean(vals []float64, start, end int) float64 {
	mean, max := windowStat(vals, start, end)
	return clamp01(0.6*max + 0.4*mean)
}

// featuresAt builds the fixed feature vector for a candidate window. All
// values are finite and clamped to roughly [0,1] so tree thresholds stay
// portable across Python training and Go inference.
func (tl *highlightTimeline) featuresAt(start, duration, peakIdx int) map[string]float64 {
	features := make(map[string]float64, len(momentFeatureNames))
	for _, name := range momentFeatureNames {
		features[name] = 0
	}
	if tl == nil || tl.dur <= 0 {
		return features
	}
	if start < 0 {
		start = 0
	}
	if peakIdx < 0 {
		peakIdx = start
	}
	if peakIdx >= tl.dur {
		peakIdx = tl.dur - 1
	}
	end := start + duration
	if end > tl.dur {
		end = tl.dur
	}
	if end <= start {
		end = start + 1
		if end > tl.dur {
			end = tl.dur
		}
	}

	motion := blendMaxMean(tl.normMotion, start, end)
	audio := blendMaxMean(tl.normAudio, start, end)
	flux := 0.0
	if tl.hasFlux {
		flux = blendMaxMean(tl.normFlux, start, end)
	}
	tips := blendMaxMean(tl.normTips, start, end)
	chat := blendMaxMean(tl.normChat, start, end)
	viewer := blendMaxMean(tl.normViewer, start, end)

	// Quality: penalize black/frozen/pitch-dark seconds inside the window.
	good := 0
	for s := start; s < end; s++ {
		if tl.quality.BadSec[s] {
			continue
		}
		if y, ok := tl.quality.YAVG[s]; ok && y < highlightDarkYAVG {
			continue
		}
		good++
	}
	quality := 1.0
	if end > start {
		quality = float64(good) / float64(end-start)
	}

	// Multi-signal consensus at the peak second.
	active := 0
	if peakIdx < len(tl.normTips) && tl.normTips[peakIdx] >= 0.4 {
		active++
	}
	if peakIdx < len(tl.normChat) && tl.normChat[peakIdx] >= 0.4 {
		active++
	}
	if peakIdx < len(tl.normViewer) && tl.normViewer[peakIdx] >= 0.4 {
		active++
	}
	if (peakIdx < len(tl.normAudio) && tl.normAudio[peakIdx] >= 0.4) ||
		(peakIdx < len(tl.normMotion) && tl.normMotion[peakIdx] >= 0.4) ||
		(tl.hasFlux && peakIdx < len(tl.normFlux) && tl.normFlux[peakIdx] >= 0.4) {
		active++
	}
	combo := clamp01(float64(active) / 4.0)

	onset := 0.0
	prevIdx := peakIdx - 3
	if prevIdx >= 0 && peakIdx < len(tl.smoothed) && prevIdx < len(tl.smoothed) {
		delta := tl.smoothed[peakIdx] - tl.smoothed[prevIdx]
		if delta > 0 {
			onset = clamp01(delta / (tl.smoothed[peakIdx] + 1e-6))
		}
	}

	motionAccel := 0.0
	if len(tl.normMotion) > 1 {
		lo := peakIdx - 3
		if lo < 0 {
			lo = 0
		}
		hi := peakIdx + 1
		if hi > len(tl.normMotion) {
			hi = len(tl.normMotion)
		}
		var accel float64
		count := 0
		for i := lo + 1; i < hi; i++ {
			d := tl.normMotion[i] - tl.normMotion[i-1]
			if d > 0 {
				accel += d
			}
			count++
		}
		if count > 0 {
			motionAccel = clamp01(accel / float64(count) * 2.0)
		}
	}

	// Engagement breadth/tip quality from buckets reacting just after the peak.
	lag := tl.lagSec
	if lag <= 0 {
		lag = 10
	}
	var (
		tippers     int
		totalTokens int
		goalHit     bool
		chatMsgs    int
		chatters    int
	)
	for _, b := range tl.buckets {
		if b.T < peakIdx+lag-6 || b.T > peakIdx+lag+12 {
			continue
		}
		if b.UniqueTippers > tippers {
			tippers = b.UniqueTippers
		}
		totalTokens += b.TipTokens
		if b.GoalHit {
			goalHit = true
		}
		chatMsgs += b.MsgCount
		if b.UniqueChatters > chatters {
			chatters = b.UniqueChatters
		}
	}
	tipperBreadth := clamp01(math.Log1p(float64(tippers)) / math.Log1p(8))
	tipPerTipper := 0.0
	if totalTokens > 0 && tippers > 0 {
		tipPerTipper = clamp01(math.Log1p(float64(totalTokens)/float64(tippers)) / math.Log1p(200))
	}
	goal := 0.0
	if goalHit {
		goal = 1.0
	}

	rawMotion := clamp01(tl.motion[peakIdx])
	rawAudio := 0.0
	if peakIdx < len(tl.audio) {
		rawAudio = clamp01(tl.audio[peakIdx])
	}
	tipAbs := clamp01(math.Log1p(float64(totalTokens))/math.Log1p(1000)*0.5 + 0.5*tipperBreadth)
	chatAbs := clamp01(math.Log1p(float64(chatMsgs+chatters)) / math.Log1p(20))
	signalAbs := clamp01(0.25*rawMotion + 0.25*rawAudio + 0.25*tipAbs + 0.25*chatAbs)

	timeRatio := 0.0
	if tl.dur > 0 {
		timeRatio = clamp01(float64(start) / float64(tl.dur))
	}

	features["motion"] = clamp01(motion)
	features["audio"] = clamp01(audio)
	features["audio_flux"] = clamp01(flux)
	features["tips"] = clamp01(tips)
	features["chat"] = clamp01(chat)
	features["viewer"] = clamp01(viewer)
	features["tipper_breadth"] = tipperBreadth
	features["goal_hit"] = goal
	features["combo"] = combo
	features["quality"] = clamp01(quality)
	features["onset"] = onset
	features["duration_ratio"] = clamp01(float64(duration) / 30.0)
	features["time_ratio"] = timeRatio
	features["tip_per_tipper"] = tipPerTipper
	features["motion_accel"] = motionAccel
	features["signal_abs"] = signalAbs
	return features
}
