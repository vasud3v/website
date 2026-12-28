package database

import (
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// EngagementBucket is a compact 10-second aggregated engagement slice.
// No raw chat text is ever stored — only counts, token totals, and flags.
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

// GetRecordingEngagement loads compact 10s engagement buckets for filename,
// returning (nil, nil) if none were captured.
func (c *Client) GetRecordingEngagement(filename string) ([]EngagementBucket, error) {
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
