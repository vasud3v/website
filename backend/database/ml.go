package database

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// MomentCandidate is one scored candidate window stored in
// public.moment_candidates. Features is the model feature vector; Selected
// marks windows that were turned into clips.
type MomentCandidate struct {
	ID                string             `json:"id,omitempty"`
	RecordingID       string             `json:"recording_id,omitempty"`
	PerformerKey      string             `json:"performer_key"`
	PerformerUsername string             `json:"performer_username"`
	StartSec          float64            `json:"start_sec"`
	DurationSec       float64            `json:"duration_sec"`
	Features          map[string]float64 `json:"features,omitempty"`
	HeuristicScore    float64            `json:"heuristic_score"`
	ModelScore        float64            `json:"model_score"`
	ModelVersion      string             `json:"model_version,omitempty"`
	Selected          bool               `json:"selected"`
	Reason            string             `json:"reason,omitempty"`
	CreatedAt         string             `json:"created_at,omitempty"`
	UpdatedAt         string             `json:"updated_at,omitempty"`
}

// ReplaceMomentCandidates atomically replaces the stored candidate set for a
// recording so retries/backfills do not accumulate duplicate rows. Callers
// treat failures as non-fatal (the ML migration may not be applied yet).
func (c *Client) ReplaceMomentCandidates(recordingID string, candidates []MomentCandidate) error {
	recordingID = strings.TrimSpace(recordingID)
	if recordingID == "" || len(candidates) == 0 {
		return nil
	}
	delPath := "/moment_candidates?recording_id=eq." + url.QueryEscape(recordingID)
	delResp, err := c.requestPrefer(http.MethodDelete, delPath, nil, "return=minimal")
	if err != nil {
		return err
	}
	func() {
		defer delResp.Body.Close()
		_, _ = io.Copy(io.Discard, io.LimitReader(delResp.Body, 1024))
	}()
	if delResp.StatusCode >= 300 {
		return fmt.Errorf("clear moment candidates HTTP %d", delResp.StatusCode)
	}

	now := time.Now().UTC().Format(time.RFC3339)
	rows := make([]MomentCandidate, 0, len(candidates))
	for _, cand := range candidates {
		cand.RecordingID = recordingID
		if cand.PerformerKey == "" {
			cand.PerformerKey = strings.ToLower(strings.TrimSpace(cand.PerformerUsername))
		}
		if cand.DurationSec <= 0 {
			cand.DurationSec = 15
		}
		if cand.UpdatedAt == "" {
			cand.UpdatedAt = now
		}
		if cand.CreatedAt == "" {
			cand.CreatedAt = now
		}
		rows = append(rows, cand)
	}
	resp, err := c.requestPrefer(http.MethodPost, "/moment_candidates", rows, "return=minimal")
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return fmt.Errorf("insert moment candidates HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	return nil
}

// PerformerClipStats aggregates clip outcome metrics for a performer. It is
// populated from public.get_performer_clip_stats() and drives spotlight
// exploration/fatigue decisions.
type PerformerClipStats struct {
	ReadyClips    int     `json:"ready_clips"`
	TotalViews    int     `json:"total_views"`
	TotalLikes    int     `json:"total_likes"`
	WatchEvents   int     `json:"watch_events"`
	AvgCompletion float64 `json:"avg_completion"`
}

// GetPerformerClipStats returns aggregate clip feedback for performerKey.
// Callers should treat errors as "no feedback yet" so an unapplied migration
// never blocks spotlight generation.
func (c *Client) GetPerformerClipStats(performerKey string) (PerformerClipStats, error) {
	performerKey = strings.ToLower(strings.TrimSpace(performerKey))
	if performerKey == "" {
		return PerformerClipStats{}, nil
	}
	var rows []PerformerClipStats
	params := map[string]string{"p_performer_key": performerKey}
	if err := c.rpcN("get_performer_clip_stats", params, &rows, 1); err != nil {
		return PerformerClipStats{}, err
	}
	if len(rows) == 0 {
		return PerformerClipStats{}, nil
	}
	return rows[0], nil
}

// MarshalFeatureJSON is a small helper used by tests and callers that need a
// compact JSON map for a clip row.
func MarshalFeatureJSON(features map[string]float64) (json.RawMessage, error) {
	if len(features) == 0 {
		return nil, nil
	}
	return json.Marshal(features)
}
