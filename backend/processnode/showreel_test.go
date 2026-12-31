package processnode

import (
	"context"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/teacat/chaturbate-dvr/database"
)

func TestParseCommentTimecodes(t *testing.T) {
	got := parseCommentTimecodes("lol 1:23 and 01:02:03 wow", 4000)
	if len(got) != 2 || got[0] != 83 || got[1] != 3723 {
		t.Fatalf("unexpected timecodes: %v", got)
	}
	if got := parseCommentTimecodes("12:60 1:23:4 1234:56 1:23:45:67 T01:02:03", 4000); len(got) != 0 {
		t.Fatalf("expected invalid/boundary substrings ignored, got %v", got)
	}
	if got := parseCommentTimecodes("at 3:30", 200); len(got) != 0 {
		t.Fatalf("expected beyond-duration timestamp ignored, got %v", got)
	}
	if got := parseCommentTimecodes("at 3:19", 200); len(got) != 1 || got[0] != 199 {
		t.Fatalf("expected near-end timestamp kept, got %v", got)
	}
}

func TestSelectShowreelSegmentsRanksClustersAndOrders(t *testing.T) {
	comments := []database.Comment{
		{ID: 1, Author: "a", Content: "omg 2:00", Likes: 10},
		{ID: 2, Author: "b", Content: "5:00 nice", Likes: 1},
		{ID: 3, Author: "c", Content: "also 2:03 reaction", Likes: 3},
		{ID: 4, Author: "d", Content: "4:00 insane", Likes: 8},
		{ID: 5, Author: "e", Content: "1:00 deleted", Likes: 99, Deleted: true},
		{ID: 6, Author: "f", Content: "8:00", Likes: 0},
	}
	segments, score, ok := SelectShowreelSegments(comments, 600, 10, 2, 3)
	if !ok {
		t.Fatal("expected showreel segments")
	}
	if len(segments) != 3 {
		t.Fatalf("expected 3 segments, got %+v", segments)
	}
	if segments[0].StartSec != 118 || segments[0].EndSec != 128 || segments[0].CommentID != 1 {
		t.Fatalf("unexpected first segment: %+v", segments[0])
	}
	if segments[1].StartSec != 238 || segments[1].CommentID != 4 {
		t.Fatalf("unexpected second segment: %+v", segments[1])
	}
	if segments[2].StartSec != 298 || segments[2].CommentID != 2 {
		t.Fatalf("unexpected third segment: %+v", segments[2])
	}
	// 2:00 cluster = 11 + 4, 4:00 = 9, 5:00 = 2 => 26.
	if math.Abs(score-26) > 0.001 {
		t.Fatalf("unexpected score: %v", score)
	}
}

func TestSelectShowreelSegmentsSkipsOverlappingClusters(t *testing.T) {
	comments := []database.Comment{
		{ID: 1, Author: "a", Content: "1:00", Likes: 5},
		{ID: 2, Author: "b", Content: "2:00", Likes: 10},
		{ID: 3, Author: "c", Content: "2:08", Likes: 9},
	}
	segments, _, ok := SelectShowreelSegments(comments, 600, 10, 2, 3)
	if !ok {
		t.Fatal("expected showreel segments")
	}
	if len(segments) != 2 {
		t.Fatalf("expected overlapping 2:08 cluster skipped, got %+v", segments)
	}
	if segments[0].CommentID != 1 || segments[1].CommentID != 2 {
		t.Fatalf("unexpected selected comments: %+v", segments)
	}
}

func TestSelectShowreelSegmentsClampsEndAndHonorsMinimum(t *testing.T) {
	comments := []database.Comment{
		{ID: 1, Author: "a", Content: "9:58", Likes: 1},
	}
	if _, _, ok := SelectShowreelSegments(comments, 600, 10, 2, 10); ok {
		t.Fatal("expected single moment below minSegments=2 to be skipped")
	}
	segments, _, ok := SelectShowreelSegments(comments, 600, 10, 1, 10)
	if !ok || len(segments) != 1 {
		t.Fatalf("expected single segment with minSegments=1, got %+v ok=%v", segments, ok)
	}
	if segments[0].StartSec != 590 || segments[0].EndSec != 600 {
		t.Fatalf("expected clamped window 590-600, got %+v", segments[0])
	}
	if _, _, ok := SelectShowreelSegments(comments, 5, 10, 1, 10); ok {
		t.Fatal("expected recording shorter than segment to be skipped")
	}
}

func TestValidateShowreelSegments(t *testing.T) {
	if err := validateShowreelSegments(nil, 0); err == nil {
		t.Fatal("expected empty segments error")
	}
	if err := validateShowreelSegments([]database.ClipSegment{{StartSec: 10, EndSec: 10}}, 0); err == nil {
		t.Fatal("expected zero-length segment error")
	}
	if err := validateShowreelSegments([]database.ClipSegment{{StartSec: 0, EndSec: 10}, {StartSec: 20, EndSec: 131}}, 0); err == nil {
		t.Fatal("expected >120s total error")
	}
	if err := validateShowreelSegments([]database.ClipSegment{{StartSec: 0, EndSec: 10}}, 9); err == nil {
		t.Fatal("expected segment beyond recording duration error")
	}
	if err := validateShowreelSegments([]database.ClipSegment{{StartSec: 0, EndSec: 10}}, 10); err != nil {
		t.Fatalf("expected valid segment, got %v", err)
	}
}

func TestCreateShowreelsQueuesClipAndJob(t *testing.T) {
	var clipBody string
	var jobBodies []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/rest/v1/recordings":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`[{"id":"r1","username":"kittengirlxo","filename":"f1.mp4","duration":600}]`))
		case r.Method == http.MethodGet && r.URL.Path == "/rest/v1/comments":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`[
				{"id":1,"recording_id":"r1","author":"a","content":"1:00 hot","deleted":false},
				{"id":2,"recording_id":"r1","author":"b","content":"2:00 wow","deleted":false},
				{"id":3,"recording_id":"r1","author":"c","content":"no timestamp","deleted":false}
			]`))
		case r.Method == http.MethodGet && r.URL.Path == "/rest/v1/clips":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`[]`))
		case r.Method == http.MethodPost && r.URL.Path == "/rest/v1/rpc/get_comment_like_stats":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`[{"comment_id":1,"like_count":5},{"comment_id":2,"like_count":2},{"comment_id":3,"like_count":9}]`))
		case r.Method == http.MethodGet && r.URL.Path == "/rest/v1/upload_links":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`[{"host":"MewPocket","url":"https://mew.example/f1.mp4"}]`))
		case r.Method == http.MethodGet && r.URL.Path == "/rest/v1/upload_journal":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`[]`))
		case r.Method == http.MethodPost && r.URL.Path == "/rest/v1/clips":
			b, _ := io.ReadAll(r.Body)
			clipBody = string(b)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`[{"id":"c1","kind":"showreel","status":"queued"}]`))
		case r.Method == http.MethodPost && r.URL.Path == "/rest/v1/clip_jobs":
			b, _ := io.ReadAll(r.Body)
			jobBodies = append(jobBodies, string(b))
			w.WriteHeader(http.StatusNoContent)
		default:
			t.Errorf("unexpected request: %s %s?%s", r.Method, r.URL.Path, r.URL.RawQuery)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	c := database.NewClient(srv.URL, "test-key")
	stats, err := CreateShowreels(context.Background(), c, ShowreelOptions{
		Username:    "kittengirlxo",
		MinSegments: 2,
		MaxSegments: 10,
	}, nil, nil)
	if err != nil {
		t.Fatalf("CreateShowreels: %v", err)
	}
	if stats.RecordingsSeen != 1 || stats.ShowreelsQueued != 1 || stats.SegmentsQueued != 2 {
		t.Fatalf("unexpected stats: %+v", stats)
	}
	for _, want := range []string{
		`"kind":"showreel"`,
		`"source":"comments"`,
		`"reason":"comment_reel"`,
		`"status":"queued"`,
		`"recording_id":"r1"`,
		`"segments":[`,
		`"comment_id":1`,
		`"start_sec":58`,
	} {
		if !strings.Contains(clipBody, want) {
			t.Fatalf("clip body %s missing %s", clipBody, want)
		}
	}
	if len(jobBodies) != 1 || !strings.Contains(jobBodies[0], `"clip_id":"c1"`) {
		t.Fatalf("unexpected job bodies: %v", jobBodies)
	}
}

func TestCreateShowreelsSkipsExistingUnlessForced(t *testing.T) {
	var wrote bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/rest/v1/recordings":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`[{"id":"r1","username":"u","filename":"f1.mp4","duration":600}]`))
		case r.Method == http.MethodGet && r.URL.Path == "/rest/v1/comments":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`[{"id":1,"recording_id":"r1","author":"a","content":"1:00","deleted":false},{"id":2,"recording_id":"r1","author":"b","content":"2:00","deleted":false}]`))
		case r.Method == http.MethodGet && r.URL.Path == "/rest/v1/clips":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`[{"id":"c1","kind":"showreel","start_sec":58,"duration_sec":20,"status":"ready"}]`))
		case r.Method == http.MethodPost:
			wrote = true
			w.WriteHeader(http.StatusNoContent)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	c := database.NewClient(srv.URL, "test-key")
	stats, err := CreateShowreels(context.Background(), c, ShowreelOptions{Username: "u", MinSegments: 2}, nil, nil)
	if err != nil {
		t.Fatalf("CreateShowreels: %v", err)
	}
	if stats.SkippedExisting != 1 || stats.ShowreelsQueued != 0 || wrote {
		t.Fatalf("expected existing showreel skipped without writes, stats=%+v wrote=%v", stats, wrote)
	}
}
