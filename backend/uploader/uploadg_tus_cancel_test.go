package uploader

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// TestUploadgTUSCancelOnFailure: when a TUS upload fails mid-transfer (or at
// finalize), the unfinished session must be DELETEd so the account's pending
// resumable upload buffer (10 GB) is not leaked — leaked sessions caused HTTP
// 422 "Pending resumable upload buffer limit (10 GB) exceeded".
func TestUploadgTUSCancelOnFailure(t *testing.T) {
	oldBase := uploadgAPIBase
	t.Cleanup(func() { uploadgAPIBase = oldBase })

	var mu sync.Mutex
	cancelled := false

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/tus/upload":
			w.Header().Set("Location", "http://"+r.Host+"/tus/session-1")
			w.WriteHeader(http.StatusCreated)
		case r.Method == http.MethodPatch && r.URL.Path == "/tus/session-1":
			w.WriteHeader(http.StatusBadRequest)
			w.Write([]byte("chunk rejected"))
		case r.Method == http.MethodDelete && r.URL.Path == "/tus/session-1":
			if r.Header.Get("Tus-Resumable") != "1.0.0" {
				t.Errorf("Tus-Resumable = %q, want 1.0.0", r.Header.Get("Tus-Resumable"))
			}
			mu.Lock()
			cancelled = true
			mu.Unlock()
			w.WriteHeader(http.StatusNoContent)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	uploadgAPIBase = srv.URL

	payload := []byte("tus-cancel-test-payload")
	path := filepath.Join(t.TempDir(), "clip.mp4")
	if err := os.WriteFile(path, payload, 0o644); err != nil {
		t.Fatal(err)
	}

	u := NewUploadgUploader("tok-test")
	if _, err := u.uploadTUS(path, int64(len(payload)), "tok-test", nil); err == nil {
		t.Fatal("expected the TUS upload to fail at the rejected PATCH")
	}

	mu.Lock()
	defer mu.Unlock()
	if !cancelled {
		t.Fatal("failed TUS upload did not DELETE its unfinished session")
	}
}

// TestUploadgTUSFinalizeRetryOn524 verifies that transient Cloudflare 524
// timeouts on POST /tus/entries are retried instead of immediately cancelling
// a completed multi-GB upload.
func TestUploadgTUSFinalizeRetryOn524(t *testing.T) {
	oldBase := uploadgAPIBase
	oldRetryBase := uploadgFinalizeRetryBase
	uploadgFinalizeRetryBase = time.Millisecond
	t.Cleanup(func() {
		uploadgAPIBase = oldBase
		uploadgFinalizeRetryBase = oldRetryBase
	})

	var finalizeAttempts atomic.Int32
	var cancelled atomic.Bool

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/tus/upload":
			w.Header().Set("Location", "http://"+r.Host+"/tus/session-524")
			w.WriteHeader(http.StatusCreated)
		case r.Method == http.MethodPatch && r.URL.Path == "/tus/session-524":
			w.Header().Set("Upload-Offset", r.Header.Get("Upload-Length"))
			w.WriteHeader(http.StatusNoContent)
		case r.Method == http.MethodPost && r.URL.Path == "/tus/entries":
			n := finalizeAttempts.Add(1)
			if n <= 2 {
				w.WriteHeader(524)
				w.Write([]byte("error code: 524"))
				return
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			w.Write([]byte(`{"fileEntry":{"id":42,"checksum":""}}`))
		case r.Method == http.MethodPost && r.URL.Path == "/file-entries/42/shareable-link":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			w.Write([]byte(`{"link":{"hash":"abc123","expires_at":null}}`))
		case r.Method == http.MethodDelete && r.URL.Path == "/tus/session-524":
			cancelled.Store(true)
			w.WriteHeader(http.StatusNoContent)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	uploadgAPIBase = srv.URL

	payload := []byte("tus-finalize-524-payload")
	path := filepath.Join(t.TempDir(), "clip.mp4")
	if err := os.WriteFile(path, payload, 0o644); err != nil {
		t.Fatal(err)
	}

	u := NewUploadgUploader("tok-test")
	link, err := u.uploadTUS(path, int64(len(payload)), "tok-test", nil)
	if err != nil {
		t.Fatalf("expected finalize retry to succeed after 524s, got: %v", err)
	}
	if link != "https://uploadg.com/drive/s/abc123" {
		t.Fatalf("link = %q, want https://uploadg.com/drive/s/abc123", link)
	}
	if got := finalizeAttempts.Load(); got != 3 {
		t.Fatalf("finalize attempts = %d, want 3", got)
	}
	if cancelled.Load() {
		t.Fatal("completed TUS session must not be cancelled when finalize retry succeeds")
	}
}
