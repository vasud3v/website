package database

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
)

// TestWriteRetryOnCloudflare530 pins the extra write retry budget: a
// Cloudflare 530 (error code 1033) on a journal write or CompleteProcessingJob
// must be retried enough times to ride out a brief origin-connect outage.
func TestWriteRetryOnCloudflare530(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if hits.Add(1) <= 3 {
			w.WriteHeader(530)
			fmt.Fprint(w, "error code: 1033")
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer srv.Close()

	c := &Client{
		URL:    srv.URL,
		APIKey: "test-key",
		client: srv.Client(),
	}
	if err := c.SaveJournalEntry(&UploadJournal{FileHash: "h", Filename: "f.mp4", Host: "Uploadg", Status: "success", Link: "https://x"}); err != nil {
		t.Fatalf("SaveJournalEntry failed after %d attempts: %v", hits.Load(), err)
	}
	if got := hits.Load(); got < 4 {
		t.Fatalf("hits = %d, want >= 4 (530 should not fail after default 3 attempts)", got)
	}
}
