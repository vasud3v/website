package database

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestEngagementFilenameCandidates(t *testing.T) {
	got := engagementFilenameCandidates("user_2026-12-31_00-56-56.mp4.merged.mp4")
	if len(got) < 2 || got[0] != "user_2026-12-31_00-56-56.mp4.merged.mp4" || got[1] != "user_2026-12-31_00-56-56.mp4" {
		t.Fatalf("unexpected merged candidates: %v", got)
	}
	got = engagementFilenameCandidates("user_2026-12-31_00-56-56_2.mp4")
	if len(got) < 2 || got[1] != "user_2026-12-31_00-56-56.mp4" {
		t.Fatalf("unexpected split candidates: %v", got)
	}
}

func TestGetEngagementForRecordingMergesLivePending(t *testing.T) {
	start := time.Date(2026, 12, 31, 2, 5, 16, 0, time.UTC)
	startUnix := start.Unix()
	var paths []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		paths = append(paths, r.URL.Path+"?"+r.URL.RawQuery)
		w.Header().Set("Content-Type", "application/json")
		fn := r.URL.Query().Get("filename")
		if strings.HasPrefix(fn, "eq.user_2026-12-31_02-05-16.mp4") && !strings.Contains(fn, "merged") {
			// Base filename fallback for a split recording.
			_ = json.NewEncoder(w).Encode([]RecordingEngagement{{
				Filename: "user_2026-12-31_02-05-16.mp4",
				Buckets:  []EngagementBucket{{T: 10, ViewerCount: 500}},
			}})
			return
		}
		if fn == "eq.user__live__.mp4" {
			_ = json.NewEncoder(w).Encode([]RecordingEngagement{{
				Filename: "user__live__.mp4",
				Buckets: []EngagementBucket{
					{T: int(startUnix) + 10, MsgCount: 7, UniqueChatters: 3, HypeScore: 6, ViewerCount: 510},
					{T: int(startUnix) + 20, HypeScore: 4},
					{T: int(startUnix) + 30, TipTokens: 25, UniqueTippers: 1},
					{T: int(startUnix) - 600, MsgCount: 99}, // outside window
				},
			}})
			return
		}
		_ = json.NewEncoder(w).Encode([]RecordingEngagement{})
	}))
	defer srv.Close()

	c := NewClient(srv.URL, "test-key")
	buckets, err := c.GetEngagementForRecording("user_2026-12-31_02-05-16_1.mp4", "user", start, 120)
	if err != nil {
		t.Fatalf("GetEngagementForRecording: %v", err)
	}
	if len(buckets) != 3 {
		t.Fatalf("expected 3 merged buckets, got %d: %+v (paths=%v)", len(buckets), buckets, paths)
	}
	if buckets[0].T != 10 || buckets[1].T != 20 || buckets[2].T != 30 {
		t.Fatalf("unexpected relative slots: %+v", buckets)
	}
	if buckets[0].MsgCount != 7 || buckets[0].ViewerCount != 510 {
		t.Fatalf("expected pending chat/viewer merged at t=10, got %+v", buckets[0])
	}
	if buckets[1].HypeScore != 4 {
		t.Fatalf("expected pending hype bucket at t=20, got %+v", buckets[1])
	}
	if buckets[2].TipTokens != 25 {
		t.Fatalf("expected tip bucket at t=30, got %+v", buckets[2])
	}
	if strings.Contains(fmt.Sprint(paths), "99") {
		t.Fatal("unexpected outside-window bucket propagated")
	}
}
