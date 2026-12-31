package processnode

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/teacat/chaturbate-dvr/database"
)

func TestPruneDeadHighlightMirrors(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("/dead.mp4", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotFound)
	})
	mux.HandleFunc("/gone.mp4", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusGone)
	})
	mux.HandleFunc("/live.mp4", func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodHead {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		w.WriteHeader(http.StatusPartialContent)
	})
	mux.HandleFunc("/rate-limited.mp4", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusTooManyRequests)
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()

	h := &database.PerformerHighlight{
		PerformerUsername: "tester",
		ClipURL:           srv.URL + "/dead.mp4",
		ClipMirrors: map[string]string{
			"MewPocket": srv.URL + "/dead.mp4",
			"Catbox":    srv.URL + "/live.mp4",
			"AnonDrop":  srv.URL + "/gone.mp4",
			"FileDitch": srv.URL + "/rate-limited.mp4",
		},
	}

	changed, allDead := pruneDeadHighlightMirrors(context.Background(), srv.Client(), h)
	if !changed {
		t.Fatal("expected mirrors to change")
	}
	if allDead {
		t.Fatal("expected surviving mirrors")
	}
	if h.ClipURL != srv.URL+"/live.mp4" {
		t.Fatalf("expected primary promoted to live Catbox URL, got %q", h.ClipURL)
	}
	if _, ok := h.ClipMirrors["MewPocket"]; ok {
		t.Fatal("expected 404 MewPocket mirror to be pruned")
	}
	if _, ok := h.ClipMirrors["AnonDrop"]; ok {
		t.Fatal("expected 410 AnonDrop mirror to be pruned")
	}
	if _, ok := h.ClipMirrors["FileDitch"]; !ok {
		t.Fatal("expected 429 FileDitch mirror to be kept")
	}
}

func TestPruneDeadHighlightMirrorsDropsBuzzheavierPage(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusPartialContent)
	}))
	defer srv.Close()

	h := &database.PerformerHighlight{
		PerformerUsername: "tester",
		ClipURL:           "https://buzzheavier.com/abc123",
		ClipMirrors: map[string]string{
			"Buzzheavier": "https://buzzheavier.com/abc123",
			"MewPocket":   srv.URL + "/live.mp4",
		},
	}
	changed, allDead := pruneDeadHighlightMirrors(context.Background(), srv.Client(), h)
	if !changed || allDead {
		t.Fatalf("expected unplayable Buzzheavier page to be dropped, changed=%v allDead=%v", changed, allDead)
	}
	if h.ClipURL != srv.URL+"/live.mp4" {
		t.Fatalf("expected MewPocket promoted, got %q", h.ClipURL)
	}
	if _, ok := h.ClipMirrors["Buzzheavier"]; ok {
		t.Fatal("expected Buzzheavier mirror removed")
	}
}

func TestPruneDeadHighlightMirrorsAllDead(t *testing.T) {
	h := &database.PerformerHighlight{
		PerformerUsername: "tester",
		ClipURL:           "https://buzzheavier.com/dead",
		ClipMirrors: map[string]string{
			"Buzzheavier": "https://buzzheavier.com/dead",
		},
	}
	changed, allDead := pruneDeadHighlightMirrors(context.Background(), nil, h)
	if !changed || !allDead || h.ClipURL != "" {
		t.Fatalf("expected all-dead status, changed=%v allDead=%v url=%q", changed, allDead, h.ClipURL)
	}
}

func TestPrioritizeRecordingSourcesSkipsBuzzheavier(t *testing.T) {
	links := []database.RecordingSourceLink{
		{Host: "Buzzheavier", URL: "https://buzzheavier.com/page"},
		{Host: "Catbox", URL: "https://x/cat"},
	}
	got := prioritizeRecordingSources(links)
	if len(got) != 1 || got[0] != "https://x/cat" {
		t.Fatalf("expected Buzzheavier page filtered out, got %v", got)
	}
}
