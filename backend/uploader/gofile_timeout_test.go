package uploader

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestGoFileUploaderDefaultsBoundedTimeout(t *testing.T) {
	u := NewGoFileUploader()
	if u.client.Timeout != gofileUploadTimeout {
		t.Fatalf("expected client timeout %s, got %s", gofileUploadTimeout, u.client.Timeout)
	}
	if u.client.Timeout > 45*time.Minute {
		t.Fatalf("client timeout %s is too high (risks exceeding runner cap across retries)", u.client.Timeout)
	}
}

func TestGoFileUploadAbortsOnStall(t *testing.T) {
	origFmt := gofileUploadURLFmt
	origStall := gofileStallTimeout
	origTimeout := gofileUploadTimeout
	defer func() {
		gofileUploadURLFmt = origFmt
		gofileStallTimeout = origStall
		gofileUploadTimeout = origTimeout
	}()

	// Accept connection and read nothing so the streaming pipe stalls.
	block := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-block:
		case <-r.Context().Done():
		}
	}))
	defer srv.Close()
	defer close(block)

	gofileUploadURLFmt = srv.URL + "/%s"
	gofileStallTimeout = 150 * time.Millisecond
	gofileUploadTimeout = 10 * time.Second

	tmp := filepath.Join(t.TempDir(), "stall.bin")
	// Larger than a single socket buffer so pipe write blocks until stall fires.
	data := make([]byte, 8*1024*1024)
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		t.Fatalf("write temp file: %v", err)
	}

	u := NewGoFileUploader()
	start := time.Now()
	_, err := u.uploadFile("srv1", tmp, "", nil)
	elapsed := time.Since(start)
	if err == nil {
		t.Fatal("expected stall error, got nil")
	}
	if !strings.Contains(err.Error(), "stalled") {
		t.Fatalf("expected stall error message, got: %v", err)
	}
	if elapsed > 3*time.Second {
		t.Fatalf("expected stall abort quickly, took %s", elapsed)
	}
}
