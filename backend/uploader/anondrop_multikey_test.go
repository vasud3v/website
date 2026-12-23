package uploader

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestAnonDropMultiKeyRotationAndOwnerDelete(t *testing.T) {
	oldBase := anonDropBase
	t.Cleanup(func() { anonDropBase = oldBase })
	t.Setenv("ANONDROP_KEYS", "key-one, key-two")
	t.Setenv("ANONDROP_KEY", "")
	anonDropUploadRR.Store(0)
	clearTimedDisablesForTest()
	resetProbationForTest()
	t.Cleanup(func() { clearTimedDisablesForTest(); resetProbationForTest() })

	payload := []byte("anondrop-multikey-payload")
	var mu sync.Mutex
	var uploadKeys []string
	var nextID int
	deletedByKey := map[string]string{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/initiateupload":
			mu.Lock()
			uploadKeys = append(uploadKeys, r.URL.Query().Get("key"))
			nextID++
			id := fmt.Sprintf("file%d", nextID)
			mu.Unlock()
			w.Header().Set("Content-Type", "text/plain")
			fmt.Fprint(w, "sess-"+id)
		case r.Method == http.MethodPost && r.URL.Path == "/uploadchunk":
			fmt.Fprint(w, "ok")
		case r.Method == http.MethodGet && r.URL.Path == "/endupload":
			sess := r.URL.Query().Get("session_hash")
			id := strings.TrimPrefix(sess, "sess-")
			fmt.Fprintf(w, "File Link: <a href='http://%s/%s'>http://%s/%s</a>", r.Host, id, r.Host, id)
		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/file") && !strings.HasSuffix(r.URL.Path, ".mp4"):
			id := strings.TrimPrefix(r.URL.Path, "/")
			fmt.Fprintf(w, `<script>{"url":"http://%s/%s/clip.mp4?download=true"}</script>`, r.Host, id)
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/clip.mp4"):
			if r.URL.Query().Get("download") != "true" {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Content-Range", fmt.Sprintf("bytes 0-0/%d", len(payload)))
			w.WriteHeader(http.StatusPartialContent)
		case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/delete/"):
			key := r.URL.Query().Get("key")
			mu.Lock()
			deletedByKey[strings.TrimPrefix(r.URL.Path, "/delete/")] = key
			mu.Unlock()
			if key != "key-two" {
				http.Error(w, "not owner", http.StatusForbidden)
				return
			}
			fmt.Fprint(w, "deleted")
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	anonDropBase = srv.URL

	path := filepath.Join(t.TempDir(), "clip.mp4")
	if err := os.WriteFile(path, payload, 0o644); err != nil {
		t.Fatal(err)
	}

	u1 := NewAnonDropUploader()
	link1, err := u1.Upload(path)
	if err != nil {
		t.Fatalf("upload 1: %v", err)
	}
	u2 := NewAnonDropUploader()
	link2, err := u2.Upload(path)
	if err != nil {
		t.Fatalf("upload 2: %v", err)
	}

	mu.Lock()
	if len(uploadKeys) != 2 || uploadKeys[0] != "key-one" || uploadKeys[1] != "key-two" {
		t.Fatalf("upload keys = %v, want [key-one key-two]", uploadKeys)
	}
	mu.Unlock()
	if u1.LastAccountKey() != MasterAccountKey("anondrop", "key-one") {
		t.Fatalf("u1 account key = %q", u1.LastAccountKey())
	}
	if u2.LastAccountKey() != MasterAccountKey("anondrop", "key-two") {
		t.Fatalf("u2 account key = %q", u2.LastAccountKey())
	}
	if link1 == link2 {
		t.Fatalf("expected distinct file links, both %q", link1)
	}

	if err := NewAnonDropUploader().DeleteLinkWithAccount(link2, u2.LastAccountKey()); err != nil {
		t.Fatalf("DeleteLinkWithAccount: %v", err)
	}
	mu.Lock()
	if got := deletedByKey[AnonDropFileIDFromURL(link2)]; got != "key-two" {
		t.Fatalf("delete used key %q, want key-two", got)
	}
	mu.Unlock()
}

func TestAnonDropUploadKeyFailoverMarksBadKey(t *testing.T) {
	oldBase := anonDropBase
	t.Cleanup(func() { anonDropBase = oldBase })
	t.Setenv("ANONDROP_KEYS", "bad-key,good-key")
	t.Setenv("ANONDROP_KEY", "")
	anonDropUploadRR.Store(0)
	anonDropBadKeysMu.Lock()
	anonDropBadKeys = map[string]time.Time{}
	anonDropBadKeysMu.Unlock()
	clearTimedDisablesForTest()
	resetProbationForTest()
	t.Cleanup(func() {
		clearTimedDisablesForTest()
		resetProbationForTest()
		anonDropBadKeysMu.Lock()
		anonDropBadKeys = map[string]time.Time{}
		anonDropBadKeysMu.Unlock()
	})

	payload := []byte("anondrop-key-failover-payload")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/initiateupload":
			if r.URL.Query().Get("key") == "bad-key" {
				http.Error(w, "revoked", http.StatusForbidden)
				return
			}
			fmt.Fprint(w, "sess-ok")
		case r.Method == http.MethodPost && r.URL.Path == "/uploadchunk":
			fmt.Fprint(w, "ok")
		case r.Method == http.MethodGet && r.URL.Path == "/endupload":
			fmt.Fprintf(w, "File Link: <a href='http://%s/filexyz'>http://%s/filexyz</a>", r.Host, r.Host)
		case r.Method == http.MethodGet && r.URL.Path == "/filexyz":
			fmt.Fprintf(w, `<script>{"url":"http://%s/filexyz/clip.mp4?download=true"}</script>`, r.Host)
		case r.Method == http.MethodGet && r.URL.Path == "/filexyz/clip.mp4":
			w.Header().Set("Content-Range", fmt.Sprintf("bytes 0-0/%d", len(payload)))
			w.WriteHeader(http.StatusPartialContent)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	anonDropBase = srv.URL

	path := filepath.Join(t.TempDir(), "clip.mp4")
	if err := os.WriteFile(path, payload, 0o644); err != nil {
		t.Fatal(err)
	}
	u := NewAnonDropUploader()
	if _, err := u.Upload(path); err != nil {
		t.Fatalf("upload should fail over to good-key: %v", err)
	}
	if u.LastAccountKey() != MasterAccountKey("anondrop", "good-key") {
		t.Fatalf("lastAccountKey = %q, want good-key fingerprint", u.LastAccountKey())
	}
	if anonDropKeyHealthy("bad-key") {
		t.Fatal("bad-key must be marked unhealthy after 403")
	}
}
