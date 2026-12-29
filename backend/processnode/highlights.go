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
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/teacat/chaturbate-dvr/config"
	"github.com/teacat/chaturbate-dvr/database"
	"github.com/teacat/chaturbate-dvr/uploader"
)

const (
	highlightDurationSec     = 15
	highlightEdgeMarginSec   = 60
	highlightMinVideoSec     = 120
	highlightPreRollSec      = 6
	highlightSmoothWindowSec = 7
	highlightMaxBytes        = 20 * 1024 * 1024 // hard 20 MB ceiling (MewPocket small tier)
	highlightMinBytes        = 50 * 1024        // reject corrupt/empty outputs
	highlightFreshnessTTL    = 14 * 24 * time.Hour
	highlightDecayStart      = 3 * 24 * time.Hour
	highlightDarkYAVG        = 22.0
	highlightBudget          = 90 * time.Second
	highlightHostTimeout     = 45 * time.Second
	fileDitchWAFCooldown     = 30 * time.Minute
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

type highlightPeak struct {
	StartSec int
	Score    float64
	Reason   string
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

func pickBestHighlightWindowFull(quality frameQualityStats, audioMap map[int]float64, buckets []database.EngagementBucket, durationSec float64) (highlightPeak, bool) {
	motionMap := quality.Motion
	dur := int(math.Floor(durationSec))
	if dur < highlightMinVideoSec {
		return highlightPeak{}, false
	}
	startBound := highlightEdgeMarginSec
	endBound := dur - highlightEdgeMarginSec
	if endBound <= startBound+highlightDurationSec {
		return highlightPeak{}, false
	}

	motion := make([]float64, dur)
	audio := make([]float64, dur)
	tips := make([]float64, dur)
	chat := make([]float64, dur)
	viewerSpike := make([]float64, dur)
	hasAudio := false
	hasEngagement := false
	hasViewerSpike := false

	for i := 0; i < dur; i++ {
		motion[i] = motionMap[i]
		if v, ok := audioMap[i]; ok && v > 0 {
			audio[i] = v
			hasAudio = true
		}
	}

	// Shift engagement signals backwards by 10s (human reaction lag): a tip or
	// chat burst recorded at bucket b.T usually reacts to what happened at b.T-10.
	// Also compute positive viewer velocity (instant growth spikes Δviewers).
	const lagSec = 10
	prevViewers := 0
	for _, b := range buckets {
		evStart := b.T - lagSec
		if evStart < 0 {
			evStart = 0
		}
		evEnd := evStart + 10
		if evEnd > dur {
			evEnd = dur
		}
		// Log-scaled token amount weighted strongly by unique tippers so a room-wide
		// reaction (8 users tipping 25 tk) outranks a single idle whale tip.
		tipVal := 0.0
		if b.TipTokens > 0 {
			tipVal = math.Log1p(float64(b.TipTokens)) * 40.0 * (1.0 + 0.8*float64(b.UniqueTippers))
		}
		if b.GoalHit {
			tipVal += 500.0
		}
		// Fuse unique chatters, total message spam rate, emojis, and hype bursts.
		chatVal := float64(b.UniqueChatters) + 0.5*float64(b.MsgCount) + 0.6*float64(b.EmojiCount) + 0.8*float64(b.HypeScore)
		if tipVal > 0 || chatVal > 0 {
			hasEngagement = true
		}
		deltaV := 0.0
		if b.ViewerCount > 0 {
			if prevViewers > 0 && b.ViewerCount > prevViewers {
				// Use proportional growth so surges in mid-size rooms compete
				// fairly against raw counts in 40k-viewer rooms.
				base := float64(prevViewers)
				if base < 50 {
					base = 50
				}
				deltaV = float64(b.ViewerCount-prevViewers) / base
				hasViewerSpike = true
			}
			prevViewers = b.ViewerCount
		}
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

	normMotion := normalizeSeries(motion)
	normAudio := normalizeSeries(audio)
	normTips := normalizeSeries(tips)
	normChat := normalizeSeries(chat)
	normViewerSpike := normalizeSeries(viewerSpike)

	combined := make([]float64, dur)
	for i := 0; i < dur; i++ {
		if hasEngagement {
			if hasViewerSpike {
				combined[i] = 0.40*normTips[i] + 0.22*normChat[i] + 0.13*normViewerSpike[i] + 0.13*normAudio[i] + 0.12*normMotion[i]
			} else {
				combined[i] = 0.45*normTips[i] + 0.25*normChat[i] + 0.15*normAudio[i] + 0.15*normMotion[i]
			}
		} else if hasViewerSpike {
			if hasAudio {
				combined[i] = 0.30*normViewerSpike[i] + 0.45*normMotion[i] + 0.25*normAudio[i]
			} else {
				combined[i] = 0.35*normViewerSpike[i] + 0.65*normMotion[i]
			}
		} else if hasAudio {
			combined[i] = 0.65*normMotion[i] + 0.35*normAudio[i]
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
		if normAudio[i] >= 0.4 || normMotion[i] >= 0.4 {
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
	smoothed := rollingAverage(combined, highlightSmoothWindowSec)

	bestIdx := startBound
	bestScore := -1.0
	for i := startBound; i <= endBound-highlightDurationSec; i++ {
		if smoothed[i] > bestScore {
			bestScore = smoothed[i]
			bestIdx = i
		}
	}
	if bestScore <= 0 {
		// Flat/static video: still pick the midpoint so we never silently skip valid media.
		bestIdx = (startBound + endBound - highlightDurationSec) / 2
		bestScore = 0.1
	}

	// Dynamic pre-roll: snap clip start to the lowest-motion onset second in
	// [bestIdx-10 .. bestIdx-2] so the clip starts right before action builds.
	start := bestIdx - highlightPreRollSec
	if len(motionMap) > 0 {
		loPre := bestIdx - 10
		if loPre < 0 {
			loPre = 0
		}
		hiPre := bestIdx - 2
		if hiPre > loPre {
			minM := math.MaxFloat64
			for s := loPre; s <= hiPre; s++ {
				if !quality.BadSec[s] && motion[s] < minM {
					minM = motion[s]
					start = s
				}
			}
		}
	}
	if start < 0 {
		start = 0
	}
	if start+highlightDurationSec > dur {
		start = dur - highlightDurationSec
	}

	reason := "motion"
	if hasEngagement && normTips[bestIdx] >= 0.4 && normTips[bestIdx] >= normChat[bestIdx] {
		reason = "tip_spike"
	} else if hasEngagement && normChat[bestIdx] >= 0.4 {
		reason = "chat_burst"
		for _, b := range buckets {
			if b.T >= bestIdx && b.T <= bestIdx+20 && (b.HypeScore >= 5 || b.EmojiCount >= 5) {
				reason = "hype_burst"
				break
			}
		}
	} else if hasViewerSpike && normViewerSpike[bestIdx] >= 0.4 {
		reason = "viewer_spike"
	} else if hasAudio && normAudio[bestIdx] > normMotion[bestIdx] {
		reason = "audio"
	}
	return highlightPeak{
		StartSec: start,
		Score:    math.Round(bestScore*1000) / 1000,
		Reason:   reason,
	}, true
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
	if !hasAudioStream(ctx, videoPath) {
		return nil
	}
	cmd := config.FFmpegCommandContext(ctx,
		"-hide_banner", "-nostats",
		"-i", videoPath,
		"-vn",
		"-af", "asetnsamples=48000,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level",
		"-f", "null", "-",
	)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return nil // muted or missing audio stream: caller falls back to motion-only
	}
	return parseAudioRMS(stderr.String())
}

// cutHighlightClip encodes a single 15s HD MP4 clip under 20 MB (with an
// automatic 480p CRF 28 retry if the 720p encode exceeds 20 MB) plus a JPEG poster.
func cutHighlightClip(ctx context.Context, videoPath string, startSec int, outMP4, outJPG string) (int64, error) {
	encode := func(maxWidth, crf, audioKbps int) (int64, error) {
		vf := fmt.Sprintf("scale='min(%d,iw)':-2", maxWidth)
		cmd := config.FFmpegCommandContext(ctx,
			"-hide_banner", "-y",
			"-ss", strconv.Itoa(startSec),
			"-i", videoPath,
			"-t", strconv.Itoa(highlightDurationSec),
			"-vf", vf,
			"-c:v", "libx264", "-preset", "veryfast", "-crf", strconv.Itoa(crf),
			"-pix_fmt", "yuv420p",
			"-c:a", "aac", "-b:a", fmt.Sprintf("%dk", audioKbps), "-ac", "2",
			"-movflags", "+faststart",
			outMP4,
		)
		var stderr bytes.Buffer
		cmd.Stderr = &stderr
		if err := cmd.Run(); err != nil {
			return 0, fmt.Errorf("ffmpeg clip encode: %w", err)
		}
		st, err := os.Stat(outMP4)
		if err != nil {
			return 0, err
		}
		return st.Size(), nil
	}

	size, err := encode(1280, 25, 96)
	if err != nil {
		return 0, err
	}
	if size > highlightMaxBytes {
		size, err = encode(854, 28, 64)
		if err != nil {
			return 0, err
		}
	}
	if size < highlightMinBytes {
		return 0, fmt.Errorf("highlight clip too small (%d bytes)", size)
	}
	if size > highlightMaxBytes {
		return 0, fmt.Errorf("highlight clip exceeds 20 MB cap (%d bytes)", size)
	}

	// Best-effort poster frame 5s into the clip.
	posterCmd := config.FFmpegCommandContext(ctx,
		"-hide_banner", "-y",
		"-ss", strconv.Itoa(startSec+5),
		"-i", videoPath,
		"-frames:v", "1", "-update", "1", "-q:v", "4",
		outJPG,
	)
	_ = posterCmd.Run()

	return size, nil
}

// uploadHighlightMirrors uploads the clip in parallel to the 4 free, no-card
// direct-file hosts (Catbox, MewPocket clips album, FileDitch, AnonDrop), each
// bounded by highlightHostTimeout so no stalled host can hang the processor.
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

	// 5. Buzzheavier (extra anonymous mirror; kept last due to ~4d idle expiry)
	wg.Add(1)
	go runWithTimeout("Buzzheavier", func() (string, error) {
		return uploader.NewBuzzheavierUploader().Upload(clipPath)
	})

	wg.Wait()

	for _, host := range []string{"MewPocket", "Catbox", "AnonDrop", "FileDitch", "Buzzheavier"} {
		if link := mirrors[host]; link != "" {
			return link, mirrors
		}
	}
	return "", mirrors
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
	logf, warnf func(string, ...any),
) {
	if !highlightsEnabled() || client == nil || job == nil || job.Username == "" {
		return
	}
	if durationSec < highlightMinVideoSec {
		return
	}
	ctx, cancel := context.WithTimeout(parentCtx, highlightBudget)
	defer cancel()

	quality, err := analyzeMotionScore(ctx, videoPath)
	if err != nil {
		warnf("highlights: motion analysis skipped for %s: %v", job.Filename, err)
		return
	}
	audio := analyzeAudioScore(ctx, videoPath)
	buckets, _ := client.GetRecordingEngagement(job.Filename)
	peak, ok := pickBestHighlightWindowFull(quality, audio, buckets, durationSec)
	if !ok {
		return
	}

	existing, _ := client.GetPerformerHighlight(job.Username)
	allMirrorsDead := false
	if existing != nil && existing.ClipURL != "" && !shouldReplaceHighlight(existing, peak.Score, time.Now().UTC()) {
		pctx, pcancel := context.WithTimeout(ctx, 10*time.Second)
		changed, dead := pruneDeadHighlightMirrors(pctx, &http.Client{Timeout: 8 * time.Second}, existing)
		pcancel()
		allMirrorsDead = dead
		if changed && !dead {
			_ = client.UpsertPerformerHighlight(*existing)
			logf("highlights: pruned dead mirror(s) for %s (%d remaining)", job.Username, len(existing.ClipMirrors))
		}
		if !dead || existing.Locked {
			logf("highlights: keeping existing clip for %s (new=%.3f, current=%.3f, locked=%v)",
				job.Username, peak.Score, existing.Score, existing.Locked)
			return
		}
		warnf("highlights: all mirrors dead for %s — re-cutting fresh highlight", job.Username)
	}
	_ = allMirrorsDead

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

	sizeBytes, err := cutHighlightClip(ctx, videoPath, peak.StartSec, outMP4, outJPG)
	if err != nil {
		warnf("highlights: clip cut failed for %s: %v", job.Filename, err)
		return
	}

	// Note: uploaders run with a 45s per-host deadline and log failures only
	// when all 4 hosts fail.
	primaryURL, mirrors := uploadHighlightMirrors(ctx, outMP4)
	if primaryURL == "" {
		warnf("highlights: all 4 clip hosts failed for %s (MewPocket/Catbox/AnonDrop/FileDitch)", job.Filename)
		return
	}

	thumbURL := ""
	if st, serr := os.Stat(outJPG); serr == nil && st.Size() > 0 {
		if link, uerr := uploader.NewMewPocketUploader().Upload(outJPG); uerr == nil && link != "" {
			thumbURL = link
		} else if link, uerr := uploader.NewCatboxUploader().Upload(outJPG); uerr == nil && link != "" {
			thumbURL = link
		}
	}

	row := database.PerformerHighlight{
		PerformerUsername: job.Username,
		RecordingID:       recordingID,
		StartSec:          peak.StartSec,
		DurationSec:       highlightDurationSec,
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
