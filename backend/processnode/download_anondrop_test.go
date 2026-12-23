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
	"time"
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

// TestDownloadAnonDropResumesAfterUnexpectedEOF: a mid-stream premature close
// (stream: unexpected EOF) must resume from the partial bytes with a Range
// request rather than failing the master download.
func TestDownloadAnonDropResumesAfterUnexpectedEOF(t *testing.T) {
	oldBackoff, oldNoProg := anonDropDownloadBackoff, anonDropDownloadMaxNoProgress
	t.Cleanup(func() {
		anonDropDownloadBackoff, anonDropDownloadMaxNoProgress = oldBackoff, oldNoProg
	})
	anonDropDownloadBackoff = time.Millisecond
	anonDropDownloadMaxNoProgress = 2

	payload := []byte(strings.Repeat("chuglii-anondrop-resume-", 200))
	var mu sync.Mutex
	attempts := 0
	var ranges []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/pageid":
			fmt.Fprintf(w, `<script>{"url":"http://%s/pageid/clip.mp4?download=true"}</script>`, r.Host)
		case "/pageid/clip.mp4":
			mu.Lock()
			attempts++
			n := attempts
			ranges = append(ranges, r.Header.Get("Range"))
			mu.Unlock()
			if n == 1 {
				// Declare the full length, send only a prefix, then drop the
				// connection: the client sees unexpected EOF mid-stream.
				w.Header().Set("Content-Length", strconv.Itoa(len(payload)))
				w.WriteHeader(http.StatusOK)
				w.Write(payload[:1234])
				w.(http.Flusher).Flush()
				if hj, ok := w.(http.Hijacker); ok {
					if conn, _, err := hj.Hijack(); err == nil {
						conn.Close()
					}
				}
				return
			}
			start := 0
			if rh := r.Header.Get("Range"); strings.HasPrefix(rh, "bytes=") {
				start, _ = strconv.Atoi(strings.TrimSuffix(strings.TrimPrefix(rh, "bytes="), "-"))
				w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, len(payload)-1, len(payload)))
				w.WriteHeader(http.StatusPartialContent)
				w.Write(payload[start:])
				return
			}
			w.Write(payload)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	dest := filepath.Join(t.TempDir(), "clip.mp4.part")
	var logs []string
	logf := func(format string, args ...any) {
		logs = append(logs, fmt.Sprintf(format, args...))
	}
	if err := downloadAnonDrop(context.Background(), srv.URL+"/pageid", dest, logf); err != nil {
		t.Fatalf("downloadAnonDrop should resume after EOF: %v", err)
	}
	got, err := os.ReadFile(dest)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != string(payload) {
		t.Fatalf("downloaded %d bytes, want %d", len(got), len(payload))
	}
	mu.Lock()
	defer mu.Unlock()
	if attempts != 2 {
		t.Fatalf("download attempts = %d, want 2", attempts)
	}
	if ranges[1] != "bytes=1234-" {
		t.Fatalf("second attempt Range = %q, want bytes=1234-", ranges[1])
	}
}

// TestDownloadAnonDropReResolvesPageOnRetry: after a transient download
// failure the loop must re-fetch the page instead of reusing a stale direct
// URL, and must succeed with the refreshed URL.
func TestDownloadAnonDropReResolvesPageOnRetry(t *testing.T) {
	oldBackoff, oldNoProg := anonDropDownloadBackoff, anonDropDownloadMaxNoProgress
	t.Cleanup(func() {
		anonDropDownloadBackoff, anonDropDownloadMaxNoProgress = oldBackoff, oldNoProg
	})
	anonDropDownloadBackoff = time.Millisecond
	anonDropDownloadMaxNoProgress = 3

	payload := []byte("fresh-url-bytes")
	var mu sync.Mutex
	pageHits := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/pageid":
			mu.Lock()
			pageHits++
			hit := pageHits
			mu.Unlock()
			if hit == 1 {
				fmt.Fprintf(w, `<script>{"url":"http://%s/old/clip.mp4?download=true"}</script>`, r.Host)
				return
			}
			fmt.Fprintf(w, `<script>{"url":"http://%s/new/clip.mp4?download=true"}</script>`, r.Host)
		case "/old/clip.mp4":
			w.WriteHeader(http.StatusServiceUnavailable)
		case "/new/clip.mp4":
			w.Write(payload)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	dest := filepath.Join(t.TempDir(), "clip.mp4.part")
	if err := downloadAnonDrop(context.Background(), srv.URL+"/pageid", dest, func(string, ...any) {}); err != nil {
		t.Fatalf("downloadAnonDrop: %v", err)
	}
	got, _ := os.ReadFile(dest)
	if string(got) != string(payload) {
		t.Fatalf("downloaded %q, want %q", got, payload)
	}
	mu.Lock()
	defer mu.Unlock()
	if pageHits < 2 {
		t.Fatalf("page resolved %d time(s), want at least 2", pageHits)
	}
}
