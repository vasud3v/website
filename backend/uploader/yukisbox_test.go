package uploader

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func TestYukisboxUploadVerifyAndDelete(t *testing.T) {
	oldBase := yukisboxBase
	t.Cleanup(func() { yukisboxBase = oldBase })
	t.Setenv("YUKISBOX_USERHASH", "uh-test")
	clearTimedDisablesForTest()
	resetProbationForTest()
	t.Cleanup(func() { clearTimedDisablesForTest(); resetProbationForTest() })

	payload := []byte("yukisbox-upload-test-payload-0123456789")
	var mu sync.Mutex
	var sawUserhash string
	var sawFile []byte
	deleted := false
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/upload":
			if err := r.ParseMultipartForm(1 << 20); err != nil {
				t.Errorf("parse multipart: %v", err)
				http.Error(w, "bad form", http.StatusBadRequest)
				return
			}
			mu.Lock()
			sawUserhash = r.FormValue("userhash")
			f, _, ferr := r.FormFile("file")
			if ferr == nil {
				sawFile, _ = io.ReadAll(f)
				f.Close()
			}
			mu.Unlock()
			if ferr != nil {
				t.Errorf("file field: %v", ferr)
				http.Error(w, "no file", http.StatusBadRequest)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"success": true,
				"uid":     "uid123",
				"url":     "http://" + r.Host + "/file/uid123",
				"message": "ok",
			})
		case r.Method == http.MethodGet && r.URL.Path == "/file/uid123":
			if r.Header.Get("Range") != "bytes=0-0" {
				t.Errorf("probe Range = %q, want bytes=0-0", r.Header.Get("Range"))
			}
			w.Header().Set("Content-Range", fmt.Sprintf("bytes 0-0/%d", len(payload)))
			w.WriteHeader(http.StatusPartialContent)
		case r.Method == http.MethodDelete && r.URL.Path == "/api/file/uid123":
			if got := r.URL.Query().Get("userhash"); got != "uh-test" {
				t.Errorf("delete userhash = %q, want uh-test", got)
			}
			mu.Lock()
			deleted = true
			mu.Unlock()
			fmt.Fprint(w, `{"success":true}`)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	yukisboxBase = srv.URL

	path := filepath.Join(t.TempDir(), "clip.mp4")
	if err := os.WriteFile(path, payload, 0o644); err != nil {
		t.Fatal(err)
	}
	var lastHost string
	var lastCur, lastTotal int64
	link, err := NewYukisboxUploader().UploadWithProgress(path, func(host string, cur, total int64) {
		lastHost, lastCur, lastTotal = host, cur, total
	})
	if err != nil {
		t.Fatalf("UploadWithProgress: %v", err)
	}
	if link != srv.URL+"/file/uid123" {
		t.Fatalf("link = %q, want %q", link, srv.URL+"/file/uid123")
	}
	if lastHost != YukisboxHost || lastCur != int64(len(payload)) || lastTotal != int64(len(payload)) {
		t.Fatalf("progress = (%q,%d,%d), want (%q,%d,%d)", lastHost, lastCur, lastTotal, YukisboxHost, len(payload), len(payload))
	}
	mu.Lock()
	if sawUserhash != "uh-test" {
		t.Errorf("upload userhash = %q, want uh-test", sawUserhash)
	}
	if string(sawFile) != string(payload) {
		t.Errorf("uploaded bytes differ: got %q want %q", sawFile, payload)
	}
	mu.Unlock()

	if err := NewYukisboxUploader().DeleteLink(link); err != nil {
		t.Fatalf("DeleteLink: %v", err)
	}
	mu.Lock()
	if !deleted {
		t.Fatal("delete endpoint was not called")
	}
	mu.Unlock()
}

func TestYukisboxPostUploadVerifyRejectsHTML(t *testing.T) {
	oldBase := yukisboxBase
	t.Cleanup(func() { yukisboxBase = oldBase })
	t.Setenv("YUKISBOX_USERHASH", "")
	clearTimedDisablesForTest()
	resetProbationForTest()
	t.Cleanup(func() { clearTimedDisablesForTest(); resetProbationForTest() })

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/upload":
			w.Header().Set("Content-Type", "application/json")
			fmt.Fprintf(w, `{"success":true,"uid":"abc","url":"http://%s/file/abc"}`, r.Host)
		case "/file/abc":
			// Simulates a link that points at an HTML error page instead of bytes.
			w.Header().Set("Content-Type", "text/html")
			fmt.Fprint(w, "<html>gone</html>")
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	yukisboxBase = srv.URL

	path := filepath.Join(t.TempDir(), "clip.mp4")
	if err := os.WriteFile(path, []byte("hello"), 0o644); err != nil {
		t.Fatal(err)
	}
	_, err := NewYukisboxUploader().Upload(path)
	if err == nil || !strings.Contains(err.Error(), "post-upload verify failed") {
		t.Fatalf("expected post-upload verify failure, got %v", err)
	}
	probationMu.Lock()
	streak := probationFailures[YukisboxHost]
	probationMu.Unlock()
	if streak != 1 {
		t.Fatalf("probation failure streak = %d, want 1", streak)
	}
}

func TestYukisboxUIDFromURL(t *testing.T) {
	cases := map[string]string{
		"https://yukiapi.site/file/uid123":     "uid123",
		"https://yukiapi.site/v1/file/abc_1-2": "abc_1-2",
		"https://yukiapi.site/raw/xyz":         "xyz",
		"https://example.com/file/uid":         "",
		"":                                     "",
	}
	for in, want := range cases {
		if got := YukisboxUIDFromURL(in); got != want {
			t.Errorf("YukisboxUIDFromURL(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestYukisboxDeleteRequiresUserhash(t *testing.T) {
	t.Setenv("YUKISBOX_USERHASH", "")
	err := NewYukisboxUploader().DeleteLink("https://yukiapi.site/file/uid123")
	if err == nil || !strings.Contains(err.Error(), "YUKISBOX_USERHASH") {
		t.Fatalf("expected missing-userhash error, got %v", err)
	}
}

func TestYukisboxDefaultProxyCap(t *testing.T) {
	oldCap := yukisboxObservedCap.Swap(0)
	t.Cleanup(func() { yukisboxObservedCap.Store(oldCap) })
	t.Setenv("YUKISBOX_MAX_FILE_BYTES", "")
	if got := yukisboxEffectiveMax(); got != yukisboxDefaultProxyCap {
		t.Fatalf("yukisboxEffectiveMax() = %d, want default proxy cap %d", got, yukisboxDefaultProxyCap)
	}
	t.Setenv("YUKISBOX_MAX_FILE_BYTES", "500000000")
	if got := yukisboxEffectiveMax(); got != 500000000 {
		t.Fatalf("yukisboxEffectiveMax() override = %d, want 500000000", got)
	}
}
