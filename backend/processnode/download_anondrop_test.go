package processnode

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
)

func TestDownloadAnonDropResolvesPageAndResumesRange(t *testing.T) {
	payload := []byte("chuglii-anondrop-download-test-payload-0123456789")
	var mu sync.Mutex
	var rangeHeader string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/pageid":
			fmt.Fprintf(w, `<script>{"url":"%s/pageid/clip.mp4?download=true"}</script>`, "http://"+r.Host)
		case "/pageid/clip.mp4":
			if r.URL.Query().Get("download") != "true" {
				http.NotFound(w, r)
				return
			}
			mu.Lock()
			rangeHeader = r.Header.Get("Range")
			mu.Unlock()
			if ref := r.Header.Get("Referer"); !strings.HasSuffix(ref, "/pageid") {
				t.Errorf("referer = %q, want page link", ref)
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
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	dest := filepath.Join(t.TempDir(), "clip.mp4.part")
	// Simulate an interrupted earlier attempt: the download must resume from
	// these bytes with a Range request and append the rest.
	if err := os.WriteFile(dest, payload[:11], 0o644); err != nil {
		t.Fatal(err)
	}
	logf := func(string, ...any) {}
	if err := downloadAnonDrop(context.Background(), srv.URL+"/pageid", dest, logf); err != nil {
		t.Fatalf("downloadAnonDrop: %v", err)
	}
	got, err := os.ReadFile(dest)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != string(payload) {
		t.Fatalf("downloaded %q, want %q", got, payload)
	}
	mu.Lock()
	rh := rangeHeader
	mu.Unlock()
	if rh != "bytes=11-" {
		t.Fatalf("Range header = %q, want bytes=11-", rh)
	}
}

func TestDownloadAnonDropAcceptsDirectLink(t *testing.T) {
	payload := []byte("direct-link-bytes")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/id1/file.mp4" || r.URL.Query().Get("download") != "true" {
			http.NotFound(w, r)
			return
		}
		w.Write(payload)
	}))
	defer srv.Close()

	dest := filepath.Join(t.TempDir(), "file.mp4")
	if err := downloadAnonDrop(context.Background(), srv.URL+"/id1/file.mp4?download=true", dest, func(string, ...any) {}); err != nil {
		t.Fatalf("downloadAnonDrop direct: %v", err)
	}
	got, _ := os.ReadFile(dest)
	if string(got) != string(payload) {
		t.Fatalf("downloaded %q, want %q", got, payload)
	}
}

func TestDownloadAnonDropPageMissingLinkIsPermanentError(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/dead" {
			http.Error(w, "gone", http.StatusNotFound)
			return
		}
		io.WriteString(w, "<html>no file here</html>")
	}))
	defer srv.Close()

	err := downloadAnonDrop(context.Background(), srv.URL+"/dead", filepath.Join(t.TempDir(), "x.mp4.part"), func(string, ...any) {})
	if err == nil || !strings.Contains(err.Error(), "404") {
		t.Fatalf("expected 404 error, got %v", err)
	}
	if !isPermanentDownloadError(err) {
		t.Fatalf("404 must be a permanent error: %v", err)
	}
}
