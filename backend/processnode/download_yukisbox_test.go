package processnode

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func TestDownloadYukisboxResumesRange(t *testing.T) {
	payload := []byte("chuglii-yukisbox-download-test-payload-0123456789")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/file/uid123" {
			http.NotFound(w, r)
			return
		}
		rangeH := r.Header.Get("Range")
		if strings.HasPrefix(rangeH, "bytes=") {
			start, _ := strconv.Atoi(strings.TrimSuffix(strings.TrimPrefix(rangeH, "bytes="), "-"))
			if start > 0 {
				w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, len(payload)-1, len(payload)))
				w.WriteHeader(http.StatusPartialContent)
				w.Write(payload[start:])
				return
			}
		}
		w.Write(payload)
	}))
	defer srv.Close()

	dest := filepath.Join(t.TempDir(), "clip.mp4.part")
	if err := os.WriteFile(dest, payload[:9], 0o644); err != nil {
		t.Fatal(err)
	}
	if err := downloadYukisbox(context.Background(), srv.URL+"/file/uid123", dest, func(string, ...any) {}); err != nil {
		t.Fatalf("downloadYukisbox: %v", err)
	}
	got, err := os.ReadFile(dest)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != string(payload) {
		t.Fatalf("downloaded %q, want %q", got, payload)
	}
}

func TestDownloadYukisbox404IsPermanentError(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.NotFound(w, r)
	}))
	defer srv.Close()
	err := downloadYukisbox(context.Background(), srv.URL+"/file/dead", filepath.Join(t.TempDir(), "x.mp4.part"), func(string, ...any) {})
	if err == nil || !strings.Contains(err.Error(), "404") {
		t.Fatalf("expected 404 error, got %v", err)
	}
	if !isPermanentDownloadError(err) {
		t.Fatalf("404 must be permanent: %v", err)
	}
}
