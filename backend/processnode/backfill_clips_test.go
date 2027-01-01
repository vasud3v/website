package processnode

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/teacat/chaturbate-dvr/database"
)

func TestBackfillClipsQueuesEngagementMoments(t *testing.T) {
	var clipBody string
	var momentBody string
	var jobBodies []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path := r.URL.Path
		query := r.URL.RawQuery
		switch {
		case r.Method == http.MethodGet && path == "/rest/v1/recordings":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`[{"id":"r1","username":"kittengirlxo","filename":"f1.mp4","duration":400}]`))
		case r.Method == http.MethodGet && path == "/rest/v1/clips":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`[]`))
		case r.Method == http.MethodGet && path == "/rest/v1/upload_links":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`[{"host":"MewPocket","url":"https://mew.example/f1.mp4"}]`))
		case r.Method == http.MethodGet && path == "/rest/v1/upload_journal":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`[]`))
		case r.Method == http.MethodGet && path == "/rest/v1/recording_engagement":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`[{"filename":"f1.mp4","performer_username":"kittengirlxo","buckets":[{"t":210,"tip_tokens":1200,"unique_tippers":4,"goal_hit":true},{"t":100,"viewer_count":100}]}]`))
		case r.Method == http.MethodPost && path == "/rest/v1/clips":
			b, _ := io.ReadAll(r.Body)
			clipBody = string(b)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`[{"id":"c1","kind":"auto_moment","start_sec":194,"status":"queued"}]`))
		case r.Method == http.MethodDelete && path == "/rest/v1/moment_candidates":
			w.WriteHeader(http.StatusNoContent)
		case r.Method == http.MethodPost && path == "/rest/v1/moment_candidates":
			b, _ := io.ReadAll(r.Body)
			momentBody = string(b)
			w.WriteHeader(http.StatusNoContent)
		case r.Method == http.MethodPost && path == "/rest/v1/clip_jobs":
			b, _ := io.ReadAll(r.Body)
			jobBodies = append(jobBodies, string(b))
			w.WriteHeader(http.StatusNoContent)
		default:
			t.Errorf("unexpected request: %s %s?%s", r.Method, path, query)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	c := database.NewClient(srv.URL, "test-key")
	stats, err := BackfillClips(context.Background(), c, BackfillClipsOptions{
		Username: "kittengirlxo",
		Moments:  2,
	}, nil, nil)
	if err != nil {
		t.Fatalf("BackfillClips: %v", err)
	}
	if stats.RecordingsQueued != 1 || stats.ClipsQueued == 0 {
		t.Fatalf("unexpected stats: %+v", stats)
	}
	for _, want := range []string{`"kind":"auto_moment"`, `"source":"backfill_engagement"`, `"status":"queued"`, `"recording_id":"r1"`} {
		if !strings.Contains(clipBody, want) {
			t.Fatalf("clip body %s missing %s", clipBody, want)
		}
	}
	if len(jobBodies) != stats.ClipsQueued {
		t.Fatalf("expected %d clip jobs, got %d", stats.ClipsQueued, len(jobBodies))
	}
	if !strings.Contains(jobBodies[0], `"clip_id":"c1"`) {
		t.Fatalf("unexpected job body: %s", jobBodies[0])
	}
	for _, want := range []string{`"recording_id":"r1"`, `"features":{`, `"model_score":`} {
		if !strings.Contains(momentBody, want) {
			t.Fatalf("moment candidate body %s missing %s", momentBody, want)
		}
	}
	if !strings.Contains(momentBody, `"model_version":"`) {
		t.Fatalf("moment candidate body missing model_version: %s", momentBody)
	}
}

func TestBackfillClipsSkipsNoSignalWithoutAnalyze(t *testing.T) {
	var posted bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/rest/v1/recordings":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`[{"id":"r1","username":"u","filename":"f1.mp4","duration":400}]`))
		case r.Method == http.MethodGet && r.URL.Path == "/rest/v1/clips":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`[]`))
		case r.Method == http.MethodGet && r.URL.Path == "/rest/v1/upload_links":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`[{"host":"MewPocket","url":"https://mew.example/f1.mp4"}]`))
		case r.Method == http.MethodGet && r.URL.Path == "/rest/v1/recording_engagement":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`[]`))
		case r.Method == http.MethodPost:
			posted = true
			w.WriteHeader(http.StatusNoContent)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()
	c := database.NewClient(srv.URL, "test-key")
	stats, err := BackfillClips(context.Background(), c, BackfillClipsOptions{Username: "u"}, nil, nil)
	if err != nil {
		t.Fatalf("BackfillClips: %v", err)
	}
	if stats.SkippedNoSignal != 1 || stats.ClipsQueued != 0 || posted {
		t.Fatalf("expected no writes for no-signal recording, stats=%+v posted=%v", stats, posted)
	}
}
