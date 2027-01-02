package database

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// ClipSegment is one source window inside a composite clip (showreel). Times
// are seconds into the recording. CommentID/Author are optional provenance for
// segments derived from timestamped comments.
type ClipSegment struct {
	StartSec  float64 `json:"start_sec"`
	EndSec    float64 `json:"end_sec"`
	CommentID int64   `json:"comment_id,omitempty"`
	Author    string  `json:"author,omitempty"`
}

// Clip is one row in public.clips. A performer can have many clips; the
// featured spotlight clip stays in public.performer_highlights.
type Clip struct {
	ID                string             `json:"id,omitempty"`
	PerformerKey      string             `json:"performer_key"`
	PerformerUsername string             `json:"performer_username"`
	RecordingID       string             `json:"recording_id,omitempty"`
	OwnerID           string             `json:"owner_id,omitempty"`
	Kind              string             `json:"kind"`
	Source            string             `json:"source,omitempty"`
	StartSec          float64            `json:"start_sec"`
	DurationSec       float64            `json:"duration_sec"`
	Score             float64            `json:"score"`
	Reason            string             `json:"reason,omitempty"`
	Status            string             `json:"status"`
	ClipURL           string             `json:"clip_url,omitempty"`
	ClipMirrors       map[string]string  `json:"clip_mirrors,omitempty"`
	ThumbURL          string             `json:"thumb_url,omitempty"`
	SizeBytes         int64              `json:"size_bytes,omitempty"`
	Error             string             `json:"error,omitempty"`
	Segments          []ClipSegment      `json:"segments,omitempty"`
	ModelVersion      string             `json:"model_version,omitempty"`
	HeuristicScore    float64            `json:"heuristic_score,omitempty"`
	FeatureJSON       map[string]float64 `json:"feature_json,omitempty"`
	CreatedAt         string             `json:"created_at,omitempty"`
	UpdatedAt         string             `json:"updated_at,omitempty"`
	DeletedAt         string             `json:"deleted_at,omitempty"`
}

// ClipJob is one row in public.clip_jobs. clip_id is both the primary key and
// the job identity (one recoverable job per clip).
type ClipJob struct {
	ClipID      string `json:"clip_id"`
	Status      string `json:"status"`
	Attempts    int    `json:"attempts"`
	MaxAttempts int    `json:"max_attempts"`
	AvailableAt string `json:"available_at,omitempty"`
	LockedAt    string `json:"locked_at,omitempty"`
	LockedBy    string `json:"locked_by,omitempty"`
	Error       string `json:"error,omitempty"`
	CreatedAt   string `json:"created_at,omitempty"`
	UpdatedAt   string `json:"updated_at,omitempty"`
}

func decodePostgrestRows[T any](resp *http.Response) ([]T, error) {
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode >= 300 {
		return nil, fmt.Errorf("HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	trimmed := strings.TrimSpace(string(body))
	if trimmed == "" || trimmed == "null" {
		return nil, nil
	}
	var rows []T
	if err := json.Unmarshal([]byte(trimmed), &rows); err == nil {
		return rows, nil
	}
	var single T
	if err := json.Unmarshal([]byte(trimmed), &single); err != nil {
		return nil, fmt.Errorf("decode response: %w (body=%s)", err, trimmed)
	}
	return []T{single}, nil
}

// SaveClip inserts a new clip row and returns the stored row with its
// database-generated id. If clip.ID is non-empty the call upserts by id.
func (c *Client) SaveClip(clip Clip) (*Clip, error) {
	clip.PerformerUsername = strings.TrimSpace(clip.PerformerUsername)
	if clip.PerformerKey == "" {
		clip.PerformerKey = strings.ToLower(clip.PerformerUsername)
	}
	if clip.PerformerKey == "" {
		return nil, fmt.Errorf("performer_key is required")
	}
	if clip.Kind == "" {
		clip.Kind = "auto_highlight"
	}
	if clip.Status == "" {
		clip.Status = "queued"
	}
	if clip.DurationSec <= 0 {
		return nil, fmt.Errorf("duration_sec must be positive")
	}
	if clip.UpdatedAt == "" {
		clip.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
	}
	path := "/clips"
	if clip.ID != "" {
		path += "?on_conflict=id"
	}
	resp, err := c.requestPrefer(http.MethodPost, path, clip, "resolution=merge-duplicates,return=representation")
	if err != nil {
		return nil, err
	}
	if resp.StatusCode == http.StatusConflict {
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		// Auto-highlight/auto-moment clips are deduped by the DB unique index
		// idx_clips_auto_dedupe on (recording_id, kind, start_sec). A plain
		// insert (ID == "") from a retry or concurrent highlights pass hits
		// 409/23505 on the existing row — treat the existing row as the saved
		// clip instead of surfacing a warning (observed live 2027-01-02).
		if strings.Contains(string(body), "23505") || strings.Contains(string(body), "duplicate key") {
			if existing, lerr := c.findDuplicateClip(clip); lerr == nil && existing != nil {
				return existing, nil
			}
		}
		return nil, fmt.Errorf("save clip: HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	rows, err := decodePostgrestRows[Clip](resp)
	if err != nil {
		return nil, fmt.Errorf("save clip: %w", err)
	}
	if len(rows) == 0 {
		return &clip, nil
	}
	return &rows[0], nil
}

// findDuplicateClip looks up the row that owns the (recording_id, kind,
// start_sec) natural key of clip when a plain insert collides with
// idx_clips_auto_dedupe. Returns an error when no natural key is present or
// no row matches.
func (c *Client) findDuplicateClip(clip Clip) (*Clip, error) {
	if strings.TrimSpace(clip.RecordingID) == "" {
		return nil, fmt.Errorf("no recording_id")
	}
	q := url.Values{}
	q.Set("recording_id", "eq."+clip.RecordingID)
	q.Set("kind", "eq."+clip.Kind)
	q.Set("start_sec", "eq."+strconv.FormatFloat(clip.StartSec, 'f', -1, 64))
	q.Set("select", "*")
	q.Set("limit", "1")
	var rows []Clip
	if err := c.get("/clips?"+q.Encode(), &rows); err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return nil, fmt.Errorf("duplicate clip not found")
	}
	return &rows[0], nil
}

// UpdateClip patches arbitrary columns on an existing clip row.
func (c *Client) UpdateClip(id string, patch map[string]any) error {
	id = strings.TrimSpace(id)
	if id == "" {
		return fmt.Errorf("clip id is required")
	}
	if patch == nil {
		patch = map[string]any{}
	}
	if _, ok := patch["updated_at"]; !ok {
		patch["updated_at"] = time.Now().UTC().Format(time.RFC3339)
	}
	resp, err := c.requestPrefer(http.MethodPatch, "/clips?id=eq."+url.QueryEscape(id), patch, "return=minimal")
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return fmt.Errorf("update clip HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	return nil
}

// GetClip loads a clip by id. Returns (nil, nil) when not found.
func (c *Client) GetClip(id string) (*Clip, error) {
	id = strings.TrimSpace(id)
	if id == "" {
		return nil, nil
	}
	var rows []Clip
	path := "/clips?id=eq." + url.QueryEscape(id) + "&deleted_at=is.null&limit=1"
	if err := c.get(path, &rows); err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return nil, nil
	}
	return &rows[0], nil
}

// ListClipsByRecording returns all non-deleted clips for a recording ordered
// by start time. Used to persist new automatic moments without duplicating
// clips generated by earlier processing attempts or backfill runs.
func (c *Client) ListClipsByRecording(recordingID string) ([]Clip, error) {
	recordingID = strings.TrimSpace(recordingID)
	if recordingID == "" {
		return nil, nil
	}
	var clips []Clip
	path := "/clips?recording_id=eq." + url.QueryEscape(recordingID) +
		"&deleted_at=is.null&order=start_sec.asc&limit=100"
	if err := c.get(path, &clips); err != nil {
		return nil, err
	}
	return clips, nil
}

// ListClipsMissingFeatures returns ready clips that do not have a stored
// model feature vector yet, oldest first, for the feature backfill command.
func (c *Client) ListClipsMissingFeatures(limit int) ([]Clip, error) {
	if limit <= 0 || limit > 1000 {
		limit = 500
	}
	var clips []Clip
	path := "/clips?status=eq.ready&deleted_at=is.null&recording_id=not.is.null&feature_json=is.null" +
		fmt.Sprintf("&order=updated_at.asc&limit=%d", limit)
	if err := c.get(path, &clips); err != nil {
		return nil, err
	}
	return clips, nil
}

// ListReadyClipsByPerformer returns the ready clips for a performer ordered
// newest first. performerKey is lowercased to match clips.performer_key.
func (c *Client) ListReadyClipsByPerformer(performerKey string, limit int) ([]Clip, error) {
	performerKey = strings.ToLower(strings.TrimSpace(performerKey))
	if performerKey == "" {
		return nil, nil
	}
	if limit <= 0 || limit > 100 {
		limit = 24
	}
	var clips []Clip
	path := "/clips?performer_key=eq." + url.QueryEscape(performerKey) +
		"&status=eq.ready&deleted_at=is.null&clip_url=not.is.null" +
		fmt.Sprintf("&order=created_at.desc&limit=%d", limit)
	if err := c.get(path, &clips); err != nil {
		return nil, err
	}
	return clips, nil
}

// EnqueueClipJob creates or resets the single job for a clip. availableAt is
// when the worker may claim it (zero means now).
func (c *Client) EnqueueClipJob(clipID string, availableAt time.Time) error {
	clipID = strings.TrimSpace(clipID)
	if clipID == "" {
		return fmt.Errorf("clip_id is required")
	}
	if availableAt.IsZero() {
		availableAt = time.Now().UTC()
	}
	body := map[string]any{
		"clip_id":      clipID,
		"status":       "queued",
		"attempts":     0,
		"available_at": availableAt.UTC().Format(time.RFC3339),
		"error":        nil,
		"locked_at":    nil,
		"locked_by":    nil,
		"updated_at":   time.Now().UTC().Format(time.RFC3339),
	}
	resp, err := c.requestPrefer(http.MethodPost, "/clip_jobs?on_conflict=clip_id", body,
		"resolution=merge-duplicates,return=minimal")
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return fmt.Errorf("enqueue clip job HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(b)))
	}
	return nil
}

// ClaimClipJob atomically claims the oldest due queued job for workerID.
// Returns (nil, nil) when no job is claimable.
func (c *Client) ClaimClipJob(workerID string) (*ClipJob, error) {
	workerID = strings.TrimSpace(workerID)
	if workerID == "" {
		workerID = "clipworker"
	}
	resp, err := c.requestPrefer(http.MethodPost, "/rpc/claim_clip_job", map[string]any{"p_worker": workerID}, "return=representation")
	if err != nil {
		return nil, err
	}
	rows, err := decodePostgrestRows[ClipJob](resp)
	if err != nil {
		return nil, fmt.Errorf("claim clip job: %w", err)
	}
	if len(rows) == 0 {
		return nil, nil
	}
	return &rows[0], nil
}

// CompleteClipJob marks a job done.
func (c *Client) CompleteClipJob(clipID string) error {
	return c.updateClipJob(clipID, map[string]any{
		"status":    "done",
		"locked_at": nil,
		"locked_by": nil,
		"error":     nil,
	})
}

// FailClipJob records an error. When retryDelay > 0 the job is returned to the
// queue after that delay; otherwise it is marked failed.
func (c *Client) FailClipJob(clipID, errMsg string, retryDelay time.Duration) error {
	patch := map[string]any{
		"locked_at": nil,
		"locked_by": nil,
		"error":     errMsg,
	}
	if retryDelay > 0 {
		patch["status"] = "queued"
		patch["available_at"] = time.Now().UTC().Add(retryDelay).Format(time.RFC3339)
	} else {
		patch["status"] = "failed"
	}
	return c.updateClipJob(clipID, patch)
}

func (c *Client) updateClipJob(clipID string, patch map[string]any) error {
	clipID = strings.TrimSpace(clipID)
	if clipID == "" {
		return fmt.Errorf("clip_id is required")
	}
	patch["updated_at"] = time.Now().UTC().Format(time.RFC3339)
	resp, err := c.requestPrefer(http.MethodPatch, "/clip_jobs?clip_id=eq."+url.QueryEscape(clipID), patch, "return=minimal")
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return fmt.Errorf("update clip job HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(b)))
	}
	return nil
}

// RecordingSourceLink is one persisted playback mirror for a recording.
type RecordingSourceLink struct {
	Host string `json:"host"`
	URL  string `json:"url"`
}

// GetRecordingSourceLinks returns the playback links for a recording. It uses
// two separate requests (recordings then upload_links) because the deployed
// schema has no FK between upload_links and recordings for PostgREST embeds.
func (c *Client) GetRecordingSourceLinks(recordingID string) ([]RecordingSourceLink, error) {
	recordingID = strings.TrimSpace(recordingID)
	if recordingID == "" {
		return nil, nil
	}
	var links []RecordingSourceLink
	path := "/upload_links?select=host,url&recording_id=eq." + url.QueryEscape(recordingID) + "&order=uploaded_at.desc"
	if err := c.get(path, &links); err != nil {
		return nil, err
	}
	// Playback links can be wiped by a processor save or contain page URLs for
	// hosts that are not directly cuttable by ffmpeg. The upload journal keeps
	// successful direct archive copies (AnonDrop page links resolve to a direct
	// file, MewPocket and GoFileMaster links are already direct bytes), so
	// merge those in as clip sources too.
	var recs []struct {
		Filename string `json:"filename"`
	}
	if err := c.get("/recordings?id=eq."+url.QueryEscape(recordingID)+"&select=filename&limit=1", &recs); err == nil && len(recs) > 0 {
		filename := strings.TrimSpace(recs[0].Filename)
		if filename != "" {
			// Merged recordings store "<base>.merged.mp4", but the archive
			// journal row is keyed by the original "<base>" filename.
			journalNames := []string{filename}
			if strings.HasSuffix(filename, ".merged.mp4") {
				if base := strings.TrimSuffix(filename, ".merged.mp4"); base != "" {
					journalNames = append(journalNames, base)
				}
			}
			for _, name := range journalNames {
				var journal []struct {
					Host string `json:"host"`
					Link string `json:"link"`
				}
				jpath := "/upload_journal?select=host,link&status=eq.success&link=like.*&host=in.(AnonDrop,MewPocket,GoFileMaster)&filename=eq." +
					url.QueryEscape(name) + "&order=updated_at.desc"
				if err := c.get(jpath, &journal); err == nil {
					for _, j := range journal {
						links = append(links, RecordingSourceLink{Host: j.Host, URL: j.Link})
					}
				}
			}
		}
	}
	out := make([]RecordingSourceLink, 0, len(links))
	seen := make(map[string]bool, len(links))
	for _, l := range links {
		u := strings.TrimSpace(l.URL)
		if u == "" || seen[u] {
			continue
		}
		seen[u] = true
		out = append(out, l)
	}
	return out, nil
}
