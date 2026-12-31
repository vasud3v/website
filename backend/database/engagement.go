package database

import (
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"time"
)

// EngagementBucket is a compact 10-second aggregated engagement slice.
// No raw chat text is ever stored - only counts, token totals, and flags.
type EngagementBucket struct {
	T              int  `json:"t"`
	TipTokens      int  `json:"tip_tokens,omitempty"`
	UniqueTippers  int  `json:"unique_tippers,omitempty"`
	UniqueChatters int  `json:"unique_chatters,omitempty"`
	MsgCount       int  `json:"msg_count,omitempty"`
	EmojiCount     int  `json:"emoji_count,omitempty"`
	HypeScore      int  `json:"hype_score,omitempty"`
	GoalHit        bool `json:"goal_hit,omitempty"`
	ViewerCount    int  `json:"viewers,omitempty"`
}

// RecordingEngagement stores the compact timeline for a single recording.
type RecordingEngagement struct {
	Filename          string             `json:"filename"`
	PerformerUsername string             `json:"performer_username"`
	Buckets           []EngagementBucket `json:"buckets"`
	UpdatedAt         time.Time          `json:"updated_at"`
}

// SaveRecordingEngagement upserts compact 10s engagement buckets keyed by filename.
func (c *Client) SaveRecordingEngagement(rec RecordingEngagement) error {
	rec.Filename = strings.TrimSpace(rec.Filename)
	rec.PerformerUsername = strings.TrimSpace(rec.PerformerUsername)
	if rec.Filename == "" {
		return fmt.Errorf("filename is required")
	}
	if len(rec.Buckets) == 0 {
		return nil
	}
	if rec.UpdatedAt.IsZero() {
		rec.UpdatedAt = time.Now().UTC()
	}
	resp, err := c.requestPrefer(
		http.MethodPost,
		"/recording_engagement?on_conflict=filename",
		rec,
		"resolution=merge-duplicates,return=minimal",
	)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return fmt.Errorf("upsert recording_engagement HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	return nil
}

func (c *Client) getEngagementBuckets(filename string) ([]EngagementBucket, error) {
	filename = strings.TrimSpace(filename)
	if filename == "" {
		return nil, nil
	}
	var rows []RecordingEngagement
	path := fmt.Sprintf("/recording_engagement?filename=eq.%s&limit=1", url.QueryEscape(filename))
	if err := c.get(path, &rows); err != nil {
		return nil, err
	}
	if len(rows) == 0 || len(rows[0].Buckets) == 0 {
		return nil, nil
	}
	return rows[0].Buckets, nil
}

// GetRecordingEngagement loads compact 10s engagement buckets for filename,
// returning (nil, nil) if none were captured.
func (c *Client) GetRecordingEngagement(filename string) ([]EngagementBucket, error) {
	return c.getEngagementBuckets(filename)
}

// engagementFilenameCandidates returns the exact recording filename followed by
// its base forms. Recorder engagement is flushed per cycle/segment filename
// (base.mp4, base_1.mp4) while merged/split recordings are published under
// base.mp4.merged.mp4 or base_1.mp4; matching the base preserves that data.
func engagementFilenameCandidates(filename string) []string {
	filename = strings.TrimSpace(filename)
	if filename == "" {
		return nil
	}
	out := make([]string, 0, 4)
	seen := make(map[string]bool)
	add := func(name string) {
		name = strings.TrimSpace(name)
		if name != "" && !seen[name] {
			seen[name] = true
			out = append(out, name)
		}
	}
	add(filename)

	cur := filename
	for {
		low := strings.ToLower(cur)
		next := ""
		switch {
		case strings.HasSuffix(low, ".merged.mp4"):
			// Actual merge output is "<base>.mp4.merged.mp4"; removing the
			// suffix already leaves the original "<base>.mp4" filename.
			next = cur[:len(cur)-len(".merged.mp4")]
		case strings.HasSuffix(low, ".merged"):
			next = cur[:len(cur)-len(".merged")]
		default:
			// Strip a trailing _<sequence> before .mp4 / .mkv.
			dot := strings.LastIndex(cur, ".")
			if dot > 0 {
				stem := cur[:dot]
				ext := cur[dot:]
				us := strings.LastIndex(stem, "_")
				if us > 0 && us < len(stem)-1 {
					seq := stem[us+1:]
					numeric := true
					for _, r := range seq {
						if r < '0' || r > '9' {
							numeric = false
							break
						}
					}
					if numeric {
						next = stem[:us] + ext
					}
				}
			}
		}
		if next == "" || next == cur {
			break
		}
		add(next)
		cur = next
	}
	return out
}

// LiveEngagementFilename is the stable per-performer key the chat sidecar
// writes to. Its buckets use absolute Unix 10-second slots so they can be
// aligned to any recording split, merged session or max-duration chunk later.
func LiveEngagementFilename(username string) string {
	return strings.ToLower(strings.TrimSpace(username)) + "__live__.mp4"
}

func mergeEngagementBucket(dst *EngagementBucket, src EngagementBucket) {
	if src.TipTokens > dst.TipTokens {
		dst.TipTokens = src.TipTokens
	}
	if src.UniqueTippers > dst.UniqueTippers {
		dst.UniqueTippers = src.UniqueTippers
	}
	if src.UniqueChatters > dst.UniqueChatters {
		dst.UniqueChatters = src.UniqueChatters
	}
	if src.MsgCount > dst.MsgCount {
		dst.MsgCount = src.MsgCount
	}
	if src.EmojiCount > dst.EmojiCount {
		dst.EmojiCount = src.EmojiCount
	}
	if src.HypeScore > dst.HypeScore {
		dst.HypeScore = src.HypeScore
	}
	if src.ViewerCount > dst.ViewerCount {
		dst.ViewerCount = src.ViewerCount
	}
	if src.GoalHit {
		dst.GoalHit = true
	}
}

// GetEngagementForRecording returns engagement buckets aligned to recording
// t=0. It first uses the exact filename, falls back to the base recording
// filename for split/merged chunks, then overlays the chat sidecar's absolute
// live-engagement row for [recordingStart, recordingStart+duration].
func (c *Client) GetEngagementForRecording(filename, username string, recordingStart time.Time, durationSec float64) ([]EngagementBucket, error) {
	var relative []EngagementBucket
	var firstErr error
	for _, candidate := range engagementFilenameCandidates(filename) {
		buckets, err := c.getEngagementBuckets(candidate)
		if err != nil {
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		if len(buckets) > 0 {
			relative = buckets
			break
		}
	}
	if firstErr != nil && len(relative) == 0 {
		return nil, firstErr
	}

	byT := make(map[int]EngagementBucket, len(relative))
	for _, b := range relative {
		if cur, ok := byT[b.T]; ok {
			mergeEngagementBucket(&cur, b)
			byT[b.T] = cur
		} else {
			byT[b.T] = b
		}
	}

	if !recordingStart.IsZero() && username != "" && durationSec > 0 {
		pending, err := c.getEngagementBuckets(LiveEngagementFilename(username))
		if err == nil && len(pending) > 0 {
			startUnix := recordingStart.Unix()
			endUnix := startUnix + int64(math.Ceil(durationSec))
			for _, b := range pending {
				bt := int64(b.T)
				if bt < startUnix-10 || bt > endUnix+10 {
					continue
				}
				rel := int(bt - startUnix)
				if rel < 0 {
					rel = 0
				}
				if float64(rel) > durationSec {
					continue
				}
				nb := b
				nb.T = rel
				if cur, ok := byT[rel]; ok {
					mergeEngagementBucket(&cur, nb)
					byT[rel] = cur
				} else {
					byT[rel] = nb
				}
			}
		}
	}

	if len(byT) == 0 {
		return nil, nil
	}
	out := make([]EngagementBucket, 0, len(byT))
	for _, b := range byT {
		out = append(out, b)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].T < out[j].T })
	return out, nil
}
