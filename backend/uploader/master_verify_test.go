package uploader

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// TestVerifyMasterUploadLinkRetriesTransientProbe: an AnonDrop master whose
// first range probe fails transiently (e.g. 502 / timeout while the host is
// still assembling a 2 GB file) must be retried instead of failing the whole
// upload and feeding the probation streak.
func TestVerifyMasterUploadLinkRetriesTransientProbe(t *testing.T) {
	oldAttempts, oldTimeout, oldBackoff := masterVerifyAttempts, masterVerifyTimeout, masterVerifyBackoff
	t.Cleanup(func() {
		masterVerifyAttempts, masterVerifyTimeout, masterVerifyBackoff = oldAttempts, oldTimeout, oldBackoff
	})
	masterVerifyAttempts = 3
	masterVerifyTimeout = 2 * time.Second
	masterVerifyBackoff = time.Millisecond

	size := int64(1234)
	var probes atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/fileXYZ":
			fmt.Fprintf(w, `<script>{"url":"http://%s/fileXYZ/clip.mp4?download=true"}</script>`, r.Host)
		case "/fileXYZ/clip.mp4":
			if probes.Add(1) == 1 {
				http.Error(w, "still assembling", http.StatusBadGateway)
				return
			}
			w.Header().Set("Content-Range", fmt.Sprintf("bytes 0-0/%d", size))
			w.WriteHeader(http.StatusPartialContent)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	link := "http://" + srv.Listener.Addr().String() + "/fileXYZ"
	if err := verifyMasterUploadLink(AnonDropHost, link, size); err != nil {
		t.Fatalf("verify should have succeeded after retry: %v", err)
	}
	if probes.Load() != 2 {
		t.Fatalf("probe attempts = %d, want 2", probes.Load())
	}
}

// TestVerifyMasterUploadLinkDoesNotRetryDefinitiveFailure: a 404-dead link is
// not retried (no point holding the upload slot).
func TestVerifyMasterUploadLinkDoesNotRetryDefinitiveFailure(t *testing.T) {
	oldAttempts, oldTimeout, oldBackoff := masterVerifyAttempts, masterVerifyTimeout, masterVerifyBackoff
	t.Cleanup(func() {
		masterVerifyAttempts, masterVerifyTimeout, masterVerifyBackoff = oldAttempts, oldTimeout, oldBackoff
	})
	masterVerifyAttempts = 3
	masterVerifyTimeout = 2 * time.Second
	masterVerifyBackoff = time.Millisecond

	var pageHits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		pageHits.Add(1)
		http.NotFound(w, r)
	}))
	defer srv.Close()

	err := verifyMasterUploadLink(AnonDropHost, "http://"+srv.Listener.Addr().String()+"/dead", 10)
	if err == nil {
		t.Fatal("expected error for a dead link")
	}
	if !strings.Contains(err.Error(), "404") {
		t.Fatalf("unexpected error: %v", err)
	}
	if pageHits.Load() != 1 {
		t.Fatalf("dead link probed %d times, want 1", pageHits.Load())
	}
}
