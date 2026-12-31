package processnode

import (
	"strings"
	"testing"
	"time"

	"github.com/teacat/chaturbate-dvr/database"
)

func TestShouldReplaceHighlight(t *testing.T) {
	now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)

	if !shouldReplaceHighlight(nil, 0.2, now) {
		t.Fatal("expected nil existing highlight to be replaced")
	}
	if !shouldReplaceHighlight(&database.PerformerHighlight{ClipURL: ""}, 0.1, now) {
		t.Fatal("expected empty clip_url to be replaced")
	}
	fresh := &database.PerformerHighlight{ClipURL: "https://files.catbox.moe/a.mp4", Score: 0.5, UpdatedAt: now.Add(-24 * time.Hour)}
	if shouldReplaceHighlight(fresh, 0.4, now) {
		t.Fatal("expected lower score on fresh highlight to be skipped")
	}
	if !shouldReplaceHighlight(fresh, 0.7, now) {
		t.Fatal("expected strictly higher score to replace highlight")
	}
	stale := &database.PerformerHighlight{ClipURL: "https://files.catbox.moe/a.mp4", Score: 0.9, UpdatedAt: now.Add(-15 * 24 * time.Hour)}
	if !shouldReplaceHighlight(stale, 0.2, now) {
		t.Fatal("expected stale (>14d) highlight to be refreshed")
	}
}

func TestPickBestHighlightWindowShortAndNormal(t *testing.T) {
	if _, ok := pickBestHighlightWindow(nil, nil, 90); ok {
		t.Fatal("expected <120s recording to be skipped")
	}
	motion := map[int]float64{}
	audio := map[int]float64{}
	// Clear sustained peak around 200s in a 400s video.
	for i := 196; i <= 204; i++ {
		motion[i] = 0.9
		audio[i] = 0.8
	}
	peak, ok := pickBestHighlightWindow(motion, audio, 400)
	if !ok {
		t.Fatal("expected valid peak for 400s recording")
	}
	if peak.StartSec < 185 || peak.StartSec > 205 {
		t.Fatalf("unexpected start_sec=%d (wanted near 194)", peak.StartSec)
	}
	if peak.Score <= 0 {
		t.Fatalf("expected positive score, got %v", peak.Score)
	}
}

func TestPickBestHighlightWindowMutedFallback(t *testing.T) {
	motion := map[int]float64{}
	for i := 148; i <= 156; i++ {
		motion[i] = 1.0
	}
	peak, ok := pickBestHighlightWindow(motion, nil, 300)
	if !ok {
		t.Fatal("expected motion-only peak when audio is absent")
	}
	if peak.Reason != "motion" {
		t.Fatalf("expected reason=motion, got %q", peak.Reason)
	}
}

func TestParseSceneAndAudioMetadata(t *testing.T) {
	sceneOut := "frame:0 pts_time:12.4\nlavfi.scene_score=0.42\nframe:1 pts_time:13.1\nlavfi.scene_score=0.81\n"
	sc := parseSceneScores(sceneOut)
	if sc[12] != 0.42 || sc[13] != 0.81 {
		t.Fatalf("unexpected scene map: %#v", sc)
	}
	audioOut := "frame:0 pts_time:5.0\nlavfi.astats.Overall.RMS_level=-inf\nframe:1 pts_time:6.0\nlavfi.astats.Overall.RMS_level=-15.0\n"
	au := parseAudioRMS(audioOut)
	if _, exists := au[5]; exists {
		t.Fatal("expected -inf silence to be ignored")
	}
	if au[6] <= 0.6 || au[6] >= 0.75 {
		t.Fatalf("unexpected normalized RMS energy at 6s: %v", au[6])
	}
}

func TestPickBestHighlightWindowEngagementLagAlignment(t *testing.T) {
	// Tip spike occurs at t=210s (reacting to an event around 200s).
	buckets := []database.EngagementBucket{
		{T: 210, TipTokens: 1200, UniqueTippers: 4, UniqueChatters: 9, GoalHit: true},
	}
	motion := map[int]float64{200: 0.4, 201: 0.4}
	peak, ok := pickBestHighlightWindowWithEngagement(motion, nil, buckets, 400)
	if !ok {
		t.Fatal("expected valid peak with engagement buckets")
	}
	if peak.Reason != "tip_spike" {
		t.Fatalf("expected reason=tip_spike, got %q", peak.Reason)
	}
	// With 10s backward lag + 6s pre-roll, clip should start near ~194-203s.
	if peak.StartSec < 190 || peak.StartSec > 206 {
		t.Fatalf("expected lag-aligned start near 194-203s, got %d", peak.StartSec)
	}
}

func TestShouldReplaceHighlightLockAndDecay(t *testing.T) {
	now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)

	locked := &database.PerformerHighlight{
		ClipURL:   "https://files.catbox.moe/a.mp4",
		Score:     0.1,
		Locked:    true,
		UpdatedAt: now.Add(-30 * 24 * time.Hour),
	}
	if shouldReplaceHighlight(locked, 0.99, now) {
		t.Fatal("expected locked highlight never to be auto-replaced")
	}

	// At 14 days minus a sliver, 0.8 score has decayed to ~0.4 -> 0.5 should win.
	aging := &database.PerformerHighlight{
		ClipURL:   "https://files.catbox.moe/a.mp4",
		Score:     0.8,
		UpdatedAt: now.Add(-13 * 24 * time.Hour),
	}
	if !shouldReplaceHighlight(aging, 0.5, now) {
		t.Fatal("expected aging 13d highlight (score 0.8 decayed ~0.436) to be beaten by 0.5")
	}
}

func TestParseFrameQualityAndBadFramePenalty(t *testing.T) {
	out := strings.Join([]string{
		"frame:0 pts_time:10.0",
		"lavfi.scene_score=0.55",
		"lavfi.signalstats.YAVG=120.5",
		"black_start:100.0 black_end:112.0",
		"freeze_start: 150.0",
		"freeze_end: 160.0",
	}, "\n")
	q := parseFrameQuality(out)
	if q.Motion[10] != 0.55 || q.YAVG[10] != 120.5 {
		t.Fatalf("unexpected frame quality stats: %#v", q)
	}
	if !q.BadSec[105] || !q.BadSec[155] {
		t.Fatalf("expected black/frozen seconds flagged: %#v", q.BadSec)
	}

	// Bright window at 220s should beat a higher-motion black window at 105s.
	full := frameQualityStats{
		Motion: map[int]float64{},
		YAVG:   map[int]float64{},
		BadSec: map[int]bool{},
	}
	for i := 100; i <= 112; i++ {
		full.Motion[i] = 1.0
		full.BadSec[i] = true
	}
	for i := 215; i <= 227; i++ {
		full.Motion[i] = 0.6
		full.YAVG[i] = 110
	}
	peak, ok := pickBestHighlightWindowFull(full, nil, nil, 400)
	if !ok {
		t.Fatal("expected valid peak")
	}
	if peak.StartSec < 205 || peak.StartSec > 225 {
		t.Fatalf("expected bright active window near 215s to beat black window, got %d", peak.StartSec)
	}
}

func TestFileDitchWAFCooldown(t *testing.T) {
	now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
	fileDitchCooldownMu.Lock()
	fileDitchCooldownUntil = time.Time{}
	fileDitchCooldownMu.Unlock()

	if isFileDitchCoolingDown(now) {
		t.Fatal("expected cooldown inactive initially")
	}
	tripFileDitchWAFCooldown(now)
	if !isFileDitchCoolingDown(now.Add(15 * time.Minute)) {
		t.Fatal("expected cooldown active at +15m")
	}
	if isFileDitchCoolingDown(now.Add(31 * time.Minute)) {
		t.Fatal("expected cooldown expired after 30m")
	}
}

func TestPickBestHighlightWindowViewerSpike(t *testing.T) {
	// Sudden viewer jump between t=180s and t=210s (+600 viewers) with flat motion.
	buckets := []database.EngagementBucket{
		{T: 100, ViewerCount: 500},
		{T: 150, ViewerCount: 510},
		{T: 210, ViewerCount: 1110},
		{T: 260, ViewerCount: 1120},
	}
	peak, ok := pickBestHighlightWindowWithEngagement(nil, nil, buckets, 400)
	if !ok {
		t.Fatal("expected valid peak for viewer spike")
	}
	if peak.Reason != "viewer_spike" {
		t.Fatalf("expected reason=viewer_spike, got %q", peak.Reason)
	}
	if peak.StartSec < 190 || peak.StartSec > 206 {
		t.Fatalf("expected lag-aligned start near 194-203s, got %d", peak.StartSec)
	}
}

func TestPickBestHighlightWindowComboAndUniqueTippers(t *testing.T) {
	// Single 500tk tip at t=110s vs. 6 unique tippers (120tk) + hype burst at t=260s.
	buckets := []database.EngagementBucket{
		{T: 110, TipTokens: 500, UniqueTippers: 1},
		{T: 260, TipTokens: 120, UniqueTippers: 6, UniqueChatters: 8, MsgCount: 12, EmojiCount: 6, HypeScore: 12},
	}
	motion := map[int]float64{250: 0.9, 251: 0.9, 252: 0.9}
	peak, ok := pickBestHighlightWindowWithEngagement(motion, nil, buckets, 400)
	if !ok {
		t.Fatal("expected valid combo peak")
	}
	if peak.StartSec < 238 || peak.StartSec > 256 {
		t.Fatalf("expected room-wide tip+hype+motion combo near 250s to beat lone whale, got %d", peak.StartSec)
	}
}

func TestPickTopHighlightWindowsReturnsNonOverlappingPeaks(t *testing.T) {
	// Three clear peaks of decreasing strength in a 700s recording.
	motion := map[int]float64{}
	for i := 190; i <= 198; i++ {
		motion[i] = 1.0
	}
	for i := 330; i <= 338; i++ {
		motion[i] = 0.8
	}
	for i := 480; i <= 488; i++ {
		motion[i] = 0.55
	}
	peaks := pickTopHighlightWindowsFull(frameQualityStats{Motion: motion}, nil, nil, 700, 3)
	if len(peaks) != 3 {
		t.Fatalf("expected 3 peaks, got %d: %+v", len(peaks), peaks)
	}
	if peaks[0].Score < peaks[1].Score || peaks[1].Score < peaks[2].Score {
		t.Fatalf("expected peaks ordered best-first, got %+v", peaks)
	}
	for i := 0; i < len(peaks); i++ {
		for j := i + 1; j < len(peaks); j++ {
			aStart, aEnd := peaks[i].StartSec, peaks[i].StartSec+highlightDurationSec
			bStart, bEnd := peaks[j].StartSec, peaks[j].StartSec+highlightDurationSec
			if aStart < bEnd && bStart < aEnd {
				t.Fatalf("peaks %d and %d overlap: %+v", i, j, peaks)
			}
		}
	}
	// First peak must match the legacy single-peak picker.
	single, ok := pickBestHighlightWindowFull(frameQualityStats{Motion: motion}, nil, nil, 700)
	if !ok || single.StartSec != peaks[0].StartSec || single.Score != peaks[0].Score {
		t.Fatalf("first top peak %+v differs from single picker %+v", peaks[0], single)
	}
	// Limit is respected and still returns the highest-scoring moment.
	limited := pickTopHighlightWindowsFull(frameQualityStats{Motion: motion}, nil, nil, 700, 2)
	if len(limited) != 2 || limited[0].StartSec != peaks[0].StartSec {
		t.Fatalf("expected top 2 peaks, got %+v", limited)
	}
}

func TestBackfillHelpers(t *testing.T) {
	if engagementHasSignal(nil) {
		t.Fatal("nil buckets should have no signal")
	}
	if engagementHasSignal([]database.EngagementBucket{{T: 10}}) {
		t.Fatal("empty bucket should have no signal")
	}
	if !engagementHasSignal([]database.EngagementBucket{{T: 10, TipTokens: 5}}) {
		t.Fatal("tip bucket should have signal")
	}
	clips := []database.Clip{
		{Kind: "user_clip", StartSec: 50},
		{Kind: "auto_moment", StartSec: 100},
	}
	if recordingHasAutoClip(clips) != true {
		t.Fatal("expected auto_moment to count as auto clip")
	}
	if recordingHasAutoClip(clips[:1]) {
		t.Fatal("user_clip should not count as auto clip")
	}
	if !recordingHasClipNear(clips, 101.5) {
		t.Fatal("expected near auto clip to be detected")
	}
	if recordingHasClipNear(clips, 110) {
		t.Fatal("expected distant start not to collide")
	}
}
