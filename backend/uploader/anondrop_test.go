package uploader

import (
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func resetAnonDropTestState() {
	anonDropKeyMu.Lock()
	anonDropCachedKey = ""
	anonDropKeyMu.Unlock()
}

func TestAnonDropUploadChunkedAndDelete(t *testing.T) {
	oldBase, oldChunk, oldParallel, oldBackoff := anonDropBase, anonDropChunkSize, anonDropParallel, anonDropBackoff
	t.Cleanup(func() {
		anonDropBase, anonDropChunkSize, anonDropParallel, anonDropBackoff = oldBase, oldChunk, oldParallel, oldBackoff
	})
	anonDropChunkSize = 4 * 1024
	anonDropParallel = 2
	anonDropBackoff = time.Millisecond
	t.Setenv("ANONDROP_KEY", "test-key-123")
	clearTimedDisablesForTest()
	resetProbationForTest()
	t.Cleanup(func() { clearTimedDisablesForTest(); resetProbationForTest() })

	payload := make([]byte, 10*1024+17) // 3 chunks at 4 KiB
	for i := range payload {
		payload[i] = byte(i * 31)
	}
	var mu sync.Mutex
	chunks := map[int][]byte{}
	attempts := map[int]int{}
	deleted := false
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/initiateupload":
			if got := r.URL.Query().Get("key"); got != "test-key-123" {
				t.Errorf("initiate key = %q", got)
			}
			if got := r.URL.Query().Get("filename"); got != "clip.mp4" {
				t.Errorf("initiate filename = %q", got)
			}
			fmt.Fprint(w, "sess-abc")
		case r.Method == http.MethodPost && r.URL.Path == "/uploadchunk":
			if r.URL.Query().Get("session_hash") != "sess-abc" {
				t.Errorf("chunk session = %q", r.URL.Query().Get("session_hash"))
			}
			if ct := r.Header.Get("Content-Type"); ct != "application/octet-stream" {
				t.Errorf("chunk content-type = %q", ct)
			}
			idx := 0
			fmt.Sscanf(r.URL.Query().Get("chunk_index"), "%d", &idx)
			body, _ := io.ReadAll(r.Body)
			if got := r.URL.Query().Get("size"); got != fmt.Sprint(len(body)) {
				t.Errorf("chunk size param = %q, body len = %d", got, len(body))
			}
			mu.Lock()
			attempts[idx]++
			// Fail the first attempt on chunk 0 once so retry handling is exercised.
			if idx == 0 && attempts[idx] == 1 {
				mu.Unlock()
				http.Error(w, "temporary", http.StatusServiceUnavailable)
				return
			}
			chunks[idx] = body
			mu.Unlock()
			fmt.Fprint(w, "done")
		case r.Method == http.MethodGet && r.URL.Path == "/endupload":
			if r.URL.Query().Get("session_hash") != "sess-abc" {
				t.Errorf("end session = %q", r.URL.Query().Get("session_hash"))
			}
			if r.URL.Query().Get("size") == "" {
				t.Error("endupload missing size")
			}
			fmt.Fprintf(w, "File Link: <a href='%s/fileXYZ'>%s/fileXYZ</a>", "http://"+r.Host, "http://"+r.Host)
		case r.Method == http.MethodGet && r.URL.Path == "/fileXYZ":
			fmt.Fprintf(w, `<script>{"url":"%s/fileXYZ/clip.mp4?download=true"}</script>`, "http://"+r.Host)
		case r.Method == http.MethodGet && r.URL.Path == "/fileXYZ/clip.mp4":
			if r.URL.Query().Get("download") != "true" {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Content-Range", fmt.Sprintf("bytes 0-0/%d", len(payload)))
			w.WriteHeader(http.StatusPartialContent)
		case r.Method == http.MethodPost && r.URL.Path == "/delete/fileXYZ":
			if got := r.URL.Query().Get("key"); got != "test-key-123" {
				t.Errorf("delete key = %q", got)
			}
			deleted = true
			fmt.Fprint(w, "deleted")
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	anonDropBase = srv.URL

	dir := t.TempDir()
	path := filepath.Join(dir, "clip.mp4")
	if err := os.WriteFile(path, payload, 0o644); err != nil {
		t.Fatal(err)
	}

	var lastHost string
	var lastCur, lastTotal int64
	link, err := NewAnonDropUploader().UploadWithProgress(path, func(host string, cur, total int64) {
		lastHost, lastCur, lastTotal = host, cur, total
	})
	if err != nil {
		t.Fatalf("UploadWithProgress: %v", err)
	}
	if link != srv.URL+"/fileXYZ" {
		t.Fatalf("link = %q, want %q", link, srv.URL+"/fileXYZ")
	}
	if lastHost != AnonDropHost || lastCur != int64(len(payload)) || lastTotal != int64(len(payload)) {
		t.Fatalf("progress = (%q, %d, %d), want (%q, %d, %d)", lastHost, lastCur, lastTotal, AnonDropHost, len(payload), len(payload))
	}
	mu.Lock()
	if len(chunks) != 3 {
		t.Fatalf("received %d chunks, want 3", len(chunks))
	}
	var reassembled []byte
	for i := 0; i < 3; i++ {
		reassembled = append(reassembled, chunks[i]...)
	}
	mu.Unlock()
	if string(reassembled) != string(payload) {
		t.Fatalf("reassembled chunk bytes differ from uploaded file (got %d bytes want %d)", len(reassembled), len(payload))
	}

	if err := NewAnonDropUploader().DeleteLink(link); err != nil {
		t.Fatalf("DeleteLink: %v", err)
	}
	mu.Lock()
	if !deleted {
		t.Fatal("delete endpoint was not called")
	}
	mu.Unlock()
}

func TestAnonDropRegistersKeyWhenEnvMissing(t *testing.T) {
	oldBase := anonDropBase
	t.Cleanup(func() { anonDropBase = oldBase })
	t.Setenv("ANONDROP_KEY", "")
	resetAnonDropTestState()
	t.Cleanup(resetAnonDropTestState)
	clearTimedDisablesForTest()
	resetProbationForTest()
	t.Cleanup(func() { clearTimedDisablesForTest(); resetProbationForTest() })

	var sawKey string
	var mu sync.Mutex
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/register":
			fmt.Fprint(w, `<script> localStorage.setItem('userkey', 'newkey987'); open('/', '_self'); </script>`)
		case "/initiateupload":
			mu.Lock()
			sawKey = r.URL.Query().Get("key")
			mu.Unlock()
			fmt.Fprint(w, "sess1")
		case "/uploadchunk":
			io.Copy(io.Discard, r.Body)
			fmt.Fprint(w, "done")
		case "/endupload":
			fmt.Fprintf(w, "File Link: <a href='http://%s/id123'>http://%s/id123</a>", r.Host, r.Host)
		case "/id123":
			fmt.Fprintf(w, `<script>{"url":"http://%s/id123/x.mp4?download=true"}</script>`, r.Host)
		case "/id123/x.mp4":
			w.Header().Set("Content-Range", "bytes 0-0/5")
			w.WriteHeader(http.StatusPartialContent)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	anonDropBase = srv.URL

	path := filepath.Join(t.TempDir(), "x.mp4")
	if err := os.WriteFile(path, []byte("hello"), 0o644); err != nil {
		t.Fatal(err)
	}
	link, err := NewAnonDropUploader().Upload(path)
	if err != nil {
		t.Fatalf("Upload: %v", err)
	}
	if !strings.HasSuffix(link, "/id123") {
		t.Fatalf("link = %q", link)
	}
	mu.Lock()
	got := sawKey
	mu.Unlock()
	if got != "newkey987" {
		t.Fatalf("upload key = %q, want registered key newkey987", got)
	}
}

func TestAnonDropFileIDFromURL(t *testing.T) {
	cases := map[string]string{
		"https://anondrop.net/abcdef123":                        "abcdef123",
		"https://anondrop.net/abcdef123/clip.mp4?download=true": "abcdef123",
		"https://anondrop.net/abcdef123/clip.mp4":               "abcdef123",
		"https://example.com/whatever":                          "",
		"":                                                      "",
	}
	for in, want := range cases {
		if got := AnonDropFileIDFromURL(in); got != want {
			t.Errorf("AnonDropFileIDFromURL(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestAnonDropParseLink(t *testing.T) {
	link := parseAnonDropLink([]byte(`File Link: <a href='https://anondrop.net/abc123'>https://anondrop.net/abc123</a>`))
	if link != "https://anondrop.net/abc123" {
		t.Fatalf("parseAnonDropLink = %q", link)
	}
	if got := parseAnonDropLink([]byte("<html>no link</html>")); got != "" {
		t.Fatalf("parseAnonDropLink(no link) = %q", got)
	}
}

func TestAnonDropPostUploadVerifyRejectsBrokenLink(t *testing.T) {
	oldBase, oldChunk, oldParallel, oldBackoff := anonDropBase, anonDropChunkSize, anonDropParallel, anonDropBackoff
	t.Cleanup(func() {
		anonDropBase, anonDropChunkSize, anonDropParallel, anonDropBackoff = oldBase, oldChunk, oldParallel, oldBackoff
	})
	anonDropChunkSize = 1024
	anonDropParallel = 1
	anonDropBackoff = time.Millisecond
	t.Setenv("ANONDROP_KEY", "test-key-123")
	clearTimedDisablesForTest()
	resetProbationForTest()
	t.Cleanup(func() { clearTimedDisablesForTest(); resetProbationForTest() })

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/initiateupload":
			fmt.Fprint(w, "sess-dead")
		case "/uploadchunk":
			io.Copy(io.Discard, r.Body)
			fmt.Fprint(w, "done")
		case "/endupload":
			fmt.Fprintf(w, "File Link: <a href='http://%s/deadfile'>http://%s/deadfile</a>", r.Host, r.Host)
		default:
			// Page and direct link both 404: the post-upload probe must catch it.
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	anonDropBase = srv.URL

	path := filepath.Join(t.TempDir(), "clip.mp4")
	if err := os.WriteFile(path, []byte("hello-world"), 0o644); err != nil {
		t.Fatal(err)
	}
	_, err := NewAnonDropUploader().Upload(path)
	if err == nil || !strings.Contains(err.Error(), "post-upload verify failed") {
		t.Fatalf("expected post-upload verify failure, got %v", err)
	}
	probationMu.Lock()
	streak := probationFailures[AnonDropHost]
	probationMu.Unlock()
	if streak != 1 {
		t.Fatalf("probation streak = %d, want 1", streak)
	}
}
