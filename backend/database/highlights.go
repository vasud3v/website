package database

import (
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// PerformerHighlight represents the single best 15-second highlight clip
// stored per performer in public.performer_highlights ("recu.me" style).
type PerformerHighlight struct {
	PerformerKey      string            `json:"performer_key"`
	PerformerUsername string            `json:"performer_username"`
	RecordingID       string            `json:"recording_id,omitempty"`
	StartSec          int               `json:"start_sec"`
	DurationSec       int               `json:"duration_sec"`
	Score             float64           `json:"score"`
	Reason            string            `json:"reason"`
	ClipURL           string            `json:"clip_url"`
	ClipMirrors       map[string]string `json:"clip_mirrors"`
	ThumbURL          string            `json:"thumb_url,omitempty"`
	SizeBytes         int64             `json:"size_bytes"`
	Locked            bool              `json:"locked,omitempty"`
	UpdatedAt         time.Time         `json:"updated_at"`
}

// GetPerformerHighlight returns the performer's current highlight clip, or
// (nil, nil) if none exists yet.
func (c *Client) GetPerformerHighlight(username string) (*PerformerHighlight, error) {
	key := strings.ToLower(strings.TrimSpace(username))
	if key == "" {
		return nil, nil
	}
	var rows []PerformerHighlight
	path := fmt.Sprintf("/performer_highlights?performer_key=eq.%s&limit=1", url.QueryEscape(key))
	if err := c.get(path, &rows); err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return nil, nil
	}
	return &rows[0], nil
}

// UpsertPerformerHighlight saves or replaces the performer's single highlight
// clip row keyed by performer_key (lowercased performer_username).
func (c *Client) UpsertPerformerHighlight(h PerformerHighlight) error {
	h.PerformerUsername = strings.TrimSpace(h.PerformerUsername)
	h.PerformerKey = strings.ToLower(h.PerformerUsername)
	if h.PerformerKey == "" {
		return fmt.Errorf("performer username is required")
	}
	if h.ClipURL == "" {
		return fmt.Errorf("clip_url is required")
	}
	if h.DurationSec <= 0 {
		h.DurationSec = 15
	}
	if h.ClipMirrors == nil {
		h.ClipMirrors = map[string]string{}
	}
	if h.UpdatedAt.IsZero() {
		h.UpdatedAt = time.Now().UTC()
	}

	resp, err := c.requestPrefer(
		http.MethodPost,
		"/performer_highlights?on_conflict=performer_key",
		h,
		"resolution=merge-duplicates,return=minimal",
	)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return fmt.Errorf("upsert performer_highlights HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	return nil
}

// PatchPerformerHighlightThumbIfEmpty fills a missing spotlight thumb_url from
// the recording's persisted thumbnail. No-op when the row already has a thumb
// or no spotlight exists for the performer.
func (c *Client) PatchPerformerHighlightThumbIfEmpty(username, thumbURL string) error {
	key := strings.ToLower(strings.TrimSpace(username))
	thumbURL = strings.TrimSpace(thumbURL)
	if key == "" || thumbURL == "" {
		return nil
	}
	h, err := c.GetPerformerHighlight(key)
	if err != nil || h == nil || strings.TrimSpace(h.ThumbURL) != "" {
		return err
	}
	return c.patch(
		fmt.Sprintf("/performer_highlights?performer_key=eq.%s", url.QueryEscape(key)),
		map[string]any{"thumb_url": thumbURL},
	)
}

// DeletePerformerHighlight removes a performer's spotlight row. Used when every
// stored clip mirror is permanently dead so the UI never serves a broken clip.
func (c *Client) DeletePerformerHighlight(username string) error {
	key := strings.ToLower(strings.TrimSpace(username))
	if key == "" {
		return nil
	}
	return c.delete(fmt.Sprintf("/performer_highlights?performer_key=eq.%s", url.QueryEscape(key)))
}
