package uploader

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

// TestUploadgTUSCreate422FailsFast pins the buffer-exhaustion fix: a 422
// "Pending resumable upload buffer limit (10 GB)" must return immediately so
// promotion/repair does not park workers on ~5 minutes of retries per file.
func TestUploadgTUSCreate422FailsFast(t *testing.T) {
	oldBase := uploadgAPIBase
	t.Cleanup(func() { uploadgAPIBase = oldBase })

	var creates atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && r.URL.Path == "/tus/upload" {
			creates.Add(1)
			w.WriteHeader(http.StatusUnprocessableEntity)
			w.Write([]byte(`{"message":"Pending resumable upload buffer limit (10 GB) exceeded. Complete or cancel existing uploads first."}`))
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()
	uploadgAPIBase = srv.URL

	path := filepath.Join(t.TempDir(), "clip.mp4")
	if err := os.WriteFile(path, []byte("buffer-test"), 0o644); err != nil {
		t.Fatal(err)
	}
	u := NewUploadgUploader("tok-test")
	start := time.Now()
	_, err := u.uploadTUS(path, 11, "tok-test", nil)
	if err == nil {
		t.Fatal("expected 422 buffer-limit error")
	}
	if creates.Load() != 1 {
		t.Fatalf("TUS create attempts = %d, want 1 (no long retry loop)", creates.Load())
	}
	if time.Since(start) > 5*time.Second {
		t.Fatalf("422 took %s, want immediate fail", time.Since(start))
	}
}

// TestAcquireUploadgInflight pins the pending-resumable byte budget.
func TestAcquireUploadgInflight(t *testing.T) {
	t.Setenv("UPLOADG_MAX_INFLIGHT_MB", "1")
	uploadgInflightMu.Lock()
	uploadgInflightBytes = 0
	uploadgInflightMu.Unlock()
	t.Cleanup(func() {
		uploadgInflightMu.Lock()
		uploadgInflightBytes = 0
		uploadgInflightMu.Unlock()
	})

	release, ok := acquireUploadgInflight(600<<10, 0)
	if !ok {
		t.Fatal("first 600 KiB upload should fit")
	}
	if _, ok := acquireUploadgInflight(600<<10, 0); ok {
		t.Fatal("second 600 KiB upload should be deferred (1 MiB budget)")
	}
	release()
	if _, ok := acquireUploadgInflight(600<<10, 0); !ok {
		t.Fatal("budget should be free after release")
	}
}

// TestUploadgBufferBackoffFleetWide verifies that exhausting all configured
// accounts puts Uploadg into a fleet-wide cooldown so peer nodes stop
// hammering the saturated 10 GB pending buffer.
func TestUploadgBufferBackoffFleetWide(t *testing.T) {
	ClearHostBackoff("Uploadg")
	t.Cleanup(func() { ClearHostBackoff("Uploadg") })

	backoffUploadgOnBufferExhaustion(fmt.Errorf(`upload file: create tus upload failed with status 422: {"message":"Pending resumable upload buffer limit (10 GB) exceeded"}`))
	if !isFleetHostBackedOff("Uploadg") {
		t.Fatal("Uploadg should be fleet-backed-off after buffer exhaustion")
	}
	if !isHostTimedOut("Uploadg") {
		t.Fatal("Uploadg should be locally timed-disabled after buffer exhaustion")
	}
}
