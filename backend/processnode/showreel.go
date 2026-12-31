package processnode

import (
	"context"
	"fmt"
	"math"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/teacat/chaturbate-dvr/database"
)

const (
	showreelDefaultSegmentSec  = 10.0
	showreelDefaultMinSegments = 2
	showreelDefaultMaxSegments = 10
	showreelPreRollSec         = 2.0
	showreelClusterGapSec      = 5.0
)

// ShowreelOptions controls a comment-driven showreel generation pass.
type ShowreelOptions struct {
	Username       string  // empty = all performers
	RecordingID    string  // single recording UUID (overrides Username)
	Limit          int     // max showreels created/updated (0 = unlimited)
	MinSegments    int     // minimum timestamped-comment moments required
	MaxSegments    int     // maximum segments in one reel (default 10)
	SegmentSeconds float64 // seconds per segment (default 10)
	Force          bool    // rebuild existing showreel clips
	DryRun         bool    // log what would be queued without writing
}

// ShowreelStats summarizes one showreel generation pass.
type ShowreelStats struct {
	RecordingsSeen      int
	ShowreelsQueued     int
	ShowreelsUpdated    int
	SegmentsQueued      int
	SkippedExisting     int
	SkippedNoComments   int
	SkippedInsufficient int
	SkippedNoSource     int
	SkippedShort        int
	SkippedLimit        int
	Errors              int
}

type showreelMention struct {
	sec       float64
	weight    float64
	likes     int
	commentID int64
	author    string
	content   string
}

type showreelCluster struct {
	startSec float64
	endSec   float64
	weight   float64
	best     showreelMention
}

var commentTimecodeRe = regexp.MustCompile(`\d{1,3}:[0-5]\d(?::[0-5]\d)?`)

func isTimecodeWordByte(b byte) bool {
	if b == '_' || b == ':' {
		return true
	}
	if b >= '0' && b <= '9' {
		return true
	}
	if b >= 'a' && b <= 'z' {
		return true
	}
	return b >= 'A' && b <= 'Z'
}

func parseTimecodeParts(parts []string) (float64, bool) {
	switch len(parts) {
	case 2:
		mins, mok := parseSmallInt(parts[0])
		secs, sok := parseSmallInt(parts[1])
		if !mok || !sok || mins < 0 || secs < 0 || secs > 59 || mins > 999 {
			return 0, false
		}
		return float64(mins*60 + secs), true
	case 3:
		hours, hok := parseSmallInt(parts[0])
		mins, mok := parseSmallInt(parts[1])
		secs, sok := parseSmallInt(parts[2])
		if !hok || !mok || !sok || hours < 0 || mins < 0 || mins > 59 || secs < 0 || secs > 59 || hours > 999 {
			return 0, false
		}
		return float64(hours*3600 + mins*60 + secs), true
	default:
		return 0, false
	}
}

func parseSmallInt(s string) (int, bool) {
	if s == "" {
		return 0, false
	}
	n := 0
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c < '0' || c > '9' {
			return 0, false
		}
		n = n*10 + int(c-'0')
	}
	return n, true
}

// parseCommentTimecodes extracts valid m:ss / mm:ss / h:mm:ss timestamps from
// comment text. Timestamps beyond durationSec+1 are ignored when the recording
// duration is known. Matches are boundary-checked so substrings like "1234:56"
// or "1:23:4" are not treated as timecodes.
func parseCommentTimecodes(content string, durationSec float64) []float64 {
	matches := commentTimecodeRe.FindAllStringIndex(content, -1)
	if len(matches) == 0 {
		return nil
	}
	out := make([]float64, 0, len(matches))
	for _, m := range matches {
		start, end := m[0], m[1]
		if start > 0 && isTimecodeWordByte(content[start-1]) {
			continue
		}
		if end < len(content) && isTimecodeWordByte(content[end]) {
			continue
		}
		sec, ok := parseTimecodeParts(strings.Split(content[start:end], ":"))
		if !ok {
			continue
		}
		if durationSec > 0 && sec > durationSec+1 {
			continue
		}
		out = append(out, sec)
	}
	return out
}

func clampShowreelWindow(sec, durationSec, segmentSec float64) (float64, float64) {
	start := sec - showreelPreRollSec
	if start < 0 {
		start = 0
	}
	if durationSec > 0 {
		if durationSec <= segmentSec {
			start = 0
		} else if start+segmentSec > durationSec {
			start = durationSec - segmentSec
		}
	}
	end := start + segmentSec
	if durationSec > 0 && end > durationSec {
		end = durationSec
	}
	start = math.Round(start*100) / 100
	end = math.Round(end*100) / 100
	return start, end
}

// SelectShowreelSegments derives a chronological, non-overlapping set of
// segments from timestamped comments. Comment mentions are weighted by likes,
// near-identical timestamps are clustered, and the strongest clusters are
// chosen up to maxSegments / 120s total.
func SelectShowreelSegments(
	comments []database.Comment,
	durationSec, segmentSec float64,
	minSegments, maxSegments int,
) ([]database.ClipSegment, float64, bool) {
	if segmentSec <= 0 {
		segmentSec = showreelDefaultSegmentSec
	}
	if segmentSec < 2 {
		segmentSec = 2
	}
	if segmentSec > clipMaxDurationSec {
		segmentSec = clipMaxDurationSec
	}
	if minSegments <= 0 {
		minSegments = 1
	}
	if maxSegments <= 0 {
		maxSegments = showreelDefaultMaxSegments
	}
	maxByDuration := int(math.Floor(clipMaxDurationSec / segmentSec))
	if maxByDuration < 1 {
		return nil, 0, false
	}
	if maxSegments > maxByDuration {
		maxSegments = maxByDuration
	}
	if minSegments > maxSegments {
		minSegments = maxSegments
	}
	if durationSec > 0 && durationSec < segmentSec {
		return nil, 0, false
	}

	var mentions []showreelMention
	for _, c := range comments {
		if c.Deleted || strings.TrimSpace(c.Content) == "" {
			continue
		}
		likes := c.Likes
		if likes < 0 {
			likes = 0
		}
		for _, sec := range parseCommentTimecodes(c.Content, durationSec) {
			if sec <= 0 {
				continue
			}
			mentions = append(mentions, showreelMention{
				sec:       sec,
				weight:    float64(likes) + 1,
				likes:     likes,
				commentID: c.ID,
				author:    c.Author,
				content:   c.Content,
			})
		}
	}
	if len(mentions) == 0 {
		return nil, 0, false
	}

	sort.SliceStable(mentions, func(i, j int) bool {
		if mentions[i].sec == mentions[j].sec {
			return mentions[i].weight > mentions[j].weight
		}
		return mentions[i].sec < mentions[j].sec
	})

	clusters := make([]showreelCluster, 0, len(mentions))
	var cur *showreelCluster
	var curAnchor float64
	for _, m := range mentions {
		if cur == nil || m.sec-curAnchor > showreelClusterGapSec {
			start, end := clampShowreelWindow(m.sec, durationSec, segmentSec)
			if end-start < 0.5 {
				continue
			}
			clusters = append(clusters, showreelCluster{
				startSec: start,
				endSec:   end,
				weight:   m.weight,
				best:     m,
			})
			cur = &clusters[len(clusters)-1]
			curAnchor = m.sec
			continue
		}
		cur.weight += m.weight
		if m.weight > cur.best.weight || (m.weight == cur.best.weight && m.sec < cur.best.sec) {
			cur.best = m
			start, end := clampShowreelWindow(m.sec, durationSec, segmentSec)
			if end-start >= 0.5 {
				cur.startSec = start
				cur.endSec = end
			}
		}
	}

	sort.SliceStable(clusters, func(i, j int) bool {
		if clusters[i].weight == clusters[j].weight {
			return clusters[i].startSec < clusters[j].startSec
		}
		return clusters[i].weight > clusters[j].weight
	})

	selected := make([]showreelCluster, 0, maxSegments)
	for _, cl := range clusters {
		if len(selected) >= maxSegments {
			break
		}
		overlaps := false
		for _, sel := range selected {
			if cl.startSec < sel.endSec && cl.endSec > sel.startSec {
				overlaps = true
				break
			}
		}
		if overlaps {
			continue
		}
		selected = append(selected, cl)
	}
	if len(selected) < minSegments {
		return nil, 0, false
	}

	sort.SliceStable(selected, func(i, j int) bool {
		return selected[i].startSec < selected[j].startSec
	})

	segments := make([]database.ClipSegment, 0, len(selected))
	score := 0.0
	for _, sel := range selected {
		segments = append(segments, database.ClipSegment{
			StartSec:  sel.startSec,
			EndSec:    sel.endSec,
			CommentID: sel.best.commentID,
			Author:    sel.best.author,
		})
		score += sel.weight
	}
	return segments, math.Round(score*1000) / 1000, true
}

func showreelTotalDuration(segments []database.ClipSegment) float64 {
	total := 0.0
	for _, seg := range segments {
		if seg.EndSec > seg.StartSec {
			total += seg.EndSec - seg.StartSec
		}
	}
	return total
}

// CreateShowreels finds recordings with timestamped comments and queues one
// composite showreel clip per recording (kind=showreel, source=comments) for
// cmd/clipworker. Re-running is idempotent unless Force is set.
func CreateShowreels(
	ctx context.Context,
	client *database.Client,
	opts ShowreelOptions,
	logf, warnf func(string, ...any),
) (ShowreelStats, error) {
	if client == nil {
		return ShowreelStats{}, fmt.Errorf("database client is nil")
	}
	if logf == nil {
		logf = func(string, ...any) {}
	}
	if warnf == nil {
		warnf = logf
	}
	segmentSec := opts.SegmentSeconds
	if segmentSec <= 0 {
		segmentSec = showreelDefaultSegmentSec
	}
	minSegments := opts.MinSegments
	if minSegments <= 0 {
		minSegments = showreelDefaultMinSegments
	}
	maxSegments := opts.MaxSegments
	if maxSegments <= 0 {
		maxSegments = showreelDefaultMaxSegments
	}

	var (
		recordings []database.Recording
		err        error
	)
	recordingID := strings.TrimSpace(opts.RecordingID)
	username := strings.TrimSpace(opts.Username)
	switch {
	case recordingID != "":
		rec, gerr := client.GetRecordingByID(recordingID)
		if gerr != nil {
			return ShowreelStats{}, fmt.Errorf("load recording %s: %w", recordingID, gerr)
		}
		recordings = []database.Recording{*rec}
	case username != "":
		recordings, err = client.GetRecordingsByUsername(username)
	default:
		recordings, err = client.GetAllRecordings()
	}
	if err != nil {
		return ShowreelStats{}, fmt.Errorf("load recordings: %w", err)
	}

	var stats ShowreelStats
	for _, rec := range recordings {
		if ctx.Err() != nil {
			return stats, ctx.Err()
		}
		stats.RecordingsSeen++
		if opts.Limit > 0 && stats.ShowreelsQueued+stats.ShowreelsUpdated >= opts.Limit {
			stats.SkippedLimit++
			continue
		}
		if strings.TrimSpace(rec.ID) == "" || strings.TrimSpace(rec.Username) == "" {
			continue
		}
		if rec.Duration > 0 && rec.Duration < segmentSec*float64(minSegments) {
			stats.SkippedShort++
			continue
		}

		comments, cerr := client.GetCommentsByRecording(rec.ID)
		if cerr != nil {
			warnf("commentshowreel: comments failed for %s: %v", rec.Filename, cerr)
			stats.Errors++
			continue
		}
		active := make([]database.Comment, 0, len(comments))
		ids := make([]int64, 0, len(comments))
		for _, c := range comments {
			if c.Deleted || strings.TrimSpace(c.Content) == "" {
				continue
			}
			active = append(active, c)
			if c.ID > 0 {
				ids = append(ids, c.ID)
			}
		}
		if len(active) == 0 {
			stats.SkippedNoComments++
			continue
		}

		existingClips, lerr := client.ListClipsByRecording(rec.ID)
		if lerr != nil {
			warnf("commentshowreel: clips unavailable for %s (apply migration 038?): %v", rec.Filename, lerr)
			stats.Errors++
			continue
		}
		var existing *database.Clip
		for i := range existingClips {
			if existingClips[i].Kind == "showreel" {
				existing = &existingClips[i]
				break
			}
		}
		if existing != nil && !opts.Force {
			stats.SkippedExisting++
			continue
		}

		if likes, lerr := client.GetCommentLikeCounts(ids); lerr != nil {
			warnf("commentshowreel: like counts unavailable for %s (scoring without likes): %v", rec.Filename, lerr)
		} else {
			for i := range active {
				active[i].Likes = likes[active[i].ID]
			}
		}

		segments, score, ok := SelectShowreelSegments(active, rec.Duration, segmentSec, minSegments, maxSegments)
		if !ok {
			stats.SkippedInsufficient++
			continue
		}
		links, linkErr := client.GetRecordingSourceLinks(rec.ID)
		if linkErr != nil {
			warnf("commentshowreel: source links failed for %s: %v", rec.Filename, linkErr)
			stats.Errors++
			continue
		}
		if len(links) == 0 {
			stats.SkippedNoSource++
			continue
		}

		totalDur := showreelTotalDuration(segments)
		if totalDur <= 0 || totalDur > clipMaxDurationSec {
			warnf("commentshowreel: invalid total duration %.2fs for %s", totalDur, rec.Filename)
			stats.Errors++
			continue
		}
		startSec := segments[0].StartSec

		if opts.DryRun {
			action := "queue"
			if existing != nil {
				action = "update"
			}
			logf("commentshowreel: would %s showreel for %s (%d segments, %.0fs, score=%.2f)",
				action, rec.Filename, len(segments), totalDur, score)
			if existing != nil {
				stats.ShowreelsUpdated++
			} else {
				stats.ShowreelsQueued++
			}
			stats.SegmentsQueued += len(segments)
			continue
		}

		if existing != nil {
			patch := map[string]any{
				"start_sec":    startSec,
				"duration_sec": totalDur,
				"score":        score,
				"source":       "comments",
				"reason":       "comment_reel",
				"status":       "queued",
				"clip_url":     nil,
				"clip_mirrors": map[string]string{},
				"thumb_url":    nil,
				"size_bytes":   0,
				"error":        nil,
				"segments":     segments,
			}
			if uerr := client.UpdateClip(existing.ID, patch); uerr != nil {
				warnf("commentshowreel: update clip %s failed for %s: %v", existing.ID, rec.Filename, uerr)
				stats.Errors++
				continue
			}
			if jerr := client.EnqueueClipJob(existing.ID, time.Time{}); jerr != nil {
				warnf("commentshowreel: enqueue job failed for clip %s: %v", existing.ID, jerr)
				stats.Errors++
				continue
			}
			stats.ShowreelsUpdated++
			stats.SegmentsQueued += len(segments)
			logf("commentshowreel: updated showreel %s for %s (%d segments, %.0fs)", existing.ID, rec.Filename, len(segments), totalDur)
			continue
		}

		saved, serr := client.SaveClip(database.Clip{
			PerformerUsername: rec.Username,
			RecordingID:       rec.ID,
			Kind:              "showreel",
			Source:            "comments",
			StartSec:          startSec,
			DurationSec:       totalDur,
			Score:             score,
			Reason:            "comment_reel",
			Status:            "queued",
			Segments:          segments,
		})
		if serr != nil || saved == nil || saved.ID == "" {
			if serr == nil {
				serr = fmt.Errorf("save clip returned no id")
			}
			warnf("commentshowreel: save clip failed for %s: %v", rec.Filename, serr)
			stats.Errors++
			continue
		}
		if jerr := client.EnqueueClipJob(saved.ID, time.Time{}); jerr != nil {
			warnf("commentshowreel: enqueue job failed for clip %s: %v", saved.ID, jerr)
			stats.Errors++
			continue
		}
		stats.ShowreelsQueued++
		stats.SegmentsQueued += len(segments)
		logf("commentshowreel: queued showreel %s for %s (%d segments, %.0fs)", saved.ID, rec.Filename, len(segments), totalDur)
	}
	return stats, nil
}
