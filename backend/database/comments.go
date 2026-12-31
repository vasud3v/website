package database

import (
	"fmt"
	"net/url"
	"strings"
)

// Comment is a minimal row from public.comments used for comment-driven
// showreels. Likes is not a column on comments; it is filled from
// comment_likes by GetCommentLikeCounts.
type Comment struct {
	ID          int64  `json:"id"`
	RecordingID string `json:"recording_id,omitempty"`
	ParentID    *int64 `json:"parent_id,omitempty"`
	Author      string `json:"author"`
	Content     string `json:"content"`
	Deleted     bool   `json:"deleted,omitempty"`
	CreatedAt   string `json:"created_at,omitempty"`
	Likes       int    `json:"-"`
}

// GetCommentsByRecording returns all comments (including replies and deleted
// rows so callers can filter consistently) for a recording, oldest first.
func (c *Client) GetCommentsByRecording(recordingID string) ([]Comment, error) {
	recordingID = strings.TrimSpace(recordingID)
	if recordingID == "" {
		return nil, nil
	}
	var comments []Comment
	path := "/comments?recording_id=eq." + url.QueryEscape(recordingID) +
		"&select=id,recording_id,parent_id,author,content,deleted,created_at&order=created_at.asc"
	if err := c.getAllPaginated(path, &comments); err != nil {
		return nil, err
	}
	return comments, nil
}

// GetCommentLikeCounts returns like counts keyed by comment id. It first uses
// the aggregate RPC from migration 020 and falls back to counting rows from
// comment_likes if that function is unavailable.
func (c *Client) GetCommentLikeCounts(commentIDs []int64) (map[int64]int, error) {
	counts := make(map[int64]int)
	if len(commentIDs) == 0 {
		return counts, nil
	}
	ids := make([]int64, 0, len(commentIDs))
	seen := make(map[int64]bool, len(commentIDs))
	for _, id := range commentIDs {
		if id > 0 && !seen[id] {
			seen[id] = true
			ids = append(ids, id)
		}
	}
	if len(ids) == 0 {
		return counts, nil
	}

	const chunkSize = 500
	for start := 0; start < len(ids); start += chunkSize {
		end := start + chunkSize
		if end > len(ids) {
			end = len(ids)
		}
		chunk := ids[start:end]

		var rows []struct {
			CommentID int64 `json:"comment_id"`
			LikeCount int   `json:"like_count"`
		}
		err := c.rpcN("get_comment_like_stats", map[string]any{
			"p_comment_ids": chunk,
			"p_session_id":  nil,
		}, &rows, 2)
		if err == nil {
			for _, row := range rows {
				if row.CommentID > 0 {
					counts[row.CommentID] = row.LikeCount
				}
			}
			continue
		}
		if !isMissingFunctionError(err) {
			return nil, fmt.Errorf("comment like stats: %w", err)
		}

		// Compatibility path for databases where migration 020 is not applied.
		for i := 0; i < len(chunk); i += 100 {
			j := i + 100
			if j > len(chunk) {
				j = len(chunk)
			}
			parts := make([]string, 0, j-i)
			for _, id := range chunk[i:j] {
				parts = append(parts, fmt.Sprintf("%d", id))
			}
			var likes []struct {
				CommentID int64 `json:"comment_id"`
			}
			path := "/comment_likes?select=comment_id&comment_id=in.(" + strings.Join(parts, ",") + ")"
			if err := c.get(path, &likes); err != nil {
				return nil, fmt.Errorf("comment likes fallback: %w", err)
			}
			for _, like := range likes {
				if like.CommentID > 0 {
					counts[like.CommentID]++
				}
			}
		}
	}
	return counts, nil
}

func isMissingFunctionError(err error) bool {
	if err == nil {
		return false
	}
	msg := err.Error()
	return strings.Contains(msg, "PGRST202") ||
		strings.Contains(msg, "42883") ||
		strings.Contains(msg, "Could not find the function") ||
		strings.Contains(msg, "function get_comment_like_stats") ||
		strings.Contains(msg, "does not exist")
}
