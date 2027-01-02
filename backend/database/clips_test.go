package database

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestSaveClipDefaultsPerformerKey(t *testing.T) {
	var gotPrefer, gotPath, gotMethod string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotMethod = r.Method
		gotPath = r.URL.RequestURI()
		gotPrefer = r.Header.Get("Prefer")
		_, _ = io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`[{"id":"c1","performer_key":"kittengirlxo","status":"processing","clip_mirrors":{}}]`))
	}))
	defer srv.Close()

	c := NewClient(srv.URL, "test-key")
	clip, err := c.SaveClip(Clip{
		PerformerUsername: "Kittengirlxo",
		RecordingID:       "r1",
		StartSec:          12.5,
		DurationSec:       15,
		Status:            "processing",
	})
	if err != nil {
		t.Fatalf("SaveClip: %v", err)
	}
	if clip == nil || clip.ID != "c1" {
		t.Fatalf("expected saved clip c1, got %+v", clip)
	}
	if clip.PerformerKey != "kittengirlxo" {
		t.Fatalf("performer_key not lowercased: %q", clip.PerformerKey)
	}
	if gotMethod != http.MethodPost || !strings.HasPrefix(gotPath, "/rest/v1/clips") {
		t.Fatalf("unexpected request: %s %s", gotMethod, gotPath)
	}
	if !strings.Contains(gotPrefer, "return=representation") {
		t.Fatalf("unexpected Prefer: %s", gotPrefer)
	}
}

func TestClaimClipJobReturnsRepresentation(t *testing.T) {
	var gotBody map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewDecoder(r.Body).Decode(&gotBody)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`[{"clip_id":"c1","status":"processing","attempts":1,"max_attempts":3}]`))
	}))
	defer srv.Close()

	c := NewClient(srv.URL, "test-key")
	job, err := c.ClaimClipJob("w1")
	if err != nil {
		t.Fatalf("ClaimClipJob: %v", err)
	}
	if job == nil || job.ClipID != "c1" || job.Attempts != 1 {
		t.Fatalf("unexpected job: %+v", job)
	}
	if gotBody["p_worker"] != "w1" {
		t.Fatalf("unexpected rpc body: %v", gotBody)
	}
}

func TestClaimClipJobEmpty(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`[]`))
	}))
	defer srv.Close()
	c := NewClient(srv.URL, "test-key")
	job, err := c.ClaimClipJob("w1")
	if err != nil || job != nil {
		t.Fatalf("expected nil job, got %+v, %v", job, err)
	}
}

func TestGetRecordingSourceLinksFiltersEmptyURLs(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`[{"host":"MewPocket","url":"https://mew.example/a.mp4"},{"host":"Catbox","url":""},{"host":"MewPocket","url":"https://mew.example/a.mp4"}]`))
	}))
	defer srv.Close()
	c := NewClient(srv.URL, "test-key")
	links, err := c.GetRecordingSourceLinks("r1")
	if err != nil {
		t.Fatalf("GetRecordingSourceLinks: %v", err)
	}
	if len(links) != 1 || links[0].Host != "MewPocket" || links[0].URL != "https://mew.example/a.mp4" {
		t.Fatalf("unexpected links: %+v", links)
	}
}

func TestListClipsByRecordingAndPerformerQueries(t *testing.T) {
	var paths []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		paths = append(paths, r.URL.RequestURI())
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`[{"id":"c1","kind":"auto_moment","start_sec":100,"status":"ready","clip_url":"https://x/c.mp4"}]`))
	}))
	defer srv.Close()
	c := NewClient(srv.URL, "test-key")

	clips, err := c.ListClipsByRecording("r 1")
	if err != nil {
		t.Fatalf("ListClipsByRecording: %v", err)
	}
	if len(clips) != 1 || clips[0].ID != "c1" {
		t.Fatalf("unexpected clips: %+v", clips)
	}
	if !strings.Contains(paths[0], "/clips?recording_id=eq.r+1") || !strings.Contains(paths[0], "deleted_at=is.null") {
		t.Fatalf("unexpected recording clips path: %s", paths[0])
	}

	ready, err := c.ListReadyClipsByPerformer("KitTenGirlXO", 12)
	if err != nil {
		t.Fatalf("ListReadyClipsByPerformer: %v", err)
	}
	if len(ready) != 1 {
		t.Fatalf("unexpected ready clips: %+v", ready)
	}
	got := paths[1]
	for _, want := range []string{
		"/clips?performer_key=eq.kittengirlxo",
		"status=eq.ready",
		"deleted_at=is.null",
		"clip_url=not.is.null",
		"order=created_at.desc",
		"limit=12",
	} {
		if !strings.Contains(got, want) {
			t.Fatalf("ready clips path %q missing %q", got, want)
		}
	}
}

func TestEnqueueClipJobResetsAttempts(t *testing.T) {
	var gotPath, gotMethod, gotPrefer, gotBody string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.RequestURI()
		gotMethod = r.Method
		gotPrefer = r.Header.Get("Prefer")
		b, _ := io.ReadAll(r.Body)
		gotBody = string(b)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer srv.Close()
	c := NewClient(srv.URL, "test-key")
	if err := c.EnqueueClipJob("c1", time.Time{}); err != nil {
		t.Fatalf("EnqueueClipJob: %v", err)
	}
	if gotMethod != http.MethodPost || !strings.Contains(gotPath, "/clip_jobs?on_conflict=clip_id") {
		t.Fatalf("unexpected request: %s %s", gotMethod, gotPath)
	}
	if !strings.Contains(gotPrefer, "resolution=merge-duplicates") {
		t.Fatalf("unexpected Prefer: %s", gotPrefer)
	}
	if !strings.Contains(gotBody, `"attempts":0`) {
		t.Fatalf("expected attempts reset to 0: %s", gotBody)
	}
}

func TestSaveClipDuplicateNaturalKeyIsIdempotent(t *testing.T) {
	var lookups int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method == http.MethodPost && r.URL.Path == "/rest/v1/clips" {
			w.WriteHeader(http.StatusConflict)
			_, _ = w.Write([]byte(`{"code":"23505","details":"Key (recording_id, kind, start_sec)=(r1, auto_highlight, 488.00) already exists.","message":"duplicate key value violates unique constraint \"idx_clips_auto_dedupe\""}`))
			return
		}
		if r.Method == http.MethodGet && r.URL.Path == "/rest/v1/clips" {
			lookups++
			q := r.URL.Query()
			if q.Get("recording_id") != "eq.r1" || q.Get("kind") != "eq.auto_highlight" || q.Get("start_sec") != "eq.488" {
				t.Errorf("unexpected lookup query: %s", r.URL.RawQuery)
			}
			_, _ = w.Write([]byte(`[{"id":"existing-1","performer_key":"vika","recording_id":"r1","kind":"auto_highlight","start_sec":488,"status":"queued"}]`))
			return
		}
		t.Errorf("unexpected request: %s %s", r.Method, r.URL.RequestURI())
	}))
	defer srv.Close()

	c := NewClient(srv.URL, "test-key")
	clip, err := c.SaveClip(Clip{
		PerformerUsername: "vika",
		RecordingID:       "r1",
		Kind:              "auto_highlight",
		StartSec:          488,
		DurationSec:       20,
	})
	if err != nil {
		t.Fatalf("SaveClip duplicate should be idempotent, got error: %v", err)
	}
	if clip == nil || clip.ID != "existing-1" {
		t.Fatalf("expected existing clip existing-1, got %+v", clip)
	}
	if lookups != 1 {
		t.Fatalf("expected 1 duplicate lookup, got %d", lookups)
	}
}
