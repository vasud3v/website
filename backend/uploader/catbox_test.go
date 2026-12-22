package uploader

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

func TestIsRetryableCatboxError(t *testing.T) {
	cases := []struct {
		name string
		err  string
		want bool
	}{
		{"transient 412 not signed in (observed burst)", "catbox: status 412: Not signed in!", true},
		{"transient 412 invalid uploader (IP block)", "catbox: status 412: Invalid uploader", true},
		{"rate limit 429", "catbox: status 429: too many requests", true},
		{"server error 5xx", "catbox: status 520: something went wrong", true},
		{"network send failure", "catbox: send request: connection reset by peer", true},
		{"stat race", "catbox: stat file: no such file or directory", true},
		{"read failure", "catbox: read response: unexpected EOF", true},
		{"fatal 400 bad request", "catbox: status 400: invalid request", false},
		{"fatal unexpected response", "catbox: unexpected response: not a url", false},
		{"fatal empty response", "catbox: empty response", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := isRetryableCatboxError(&fakeErr{tc.err}); got != tc.want {
				t.Errorf("isRetryableCatboxError(%q) = %v, want %v", tc.err, got, tc.want)
			}
		})
	}
}

// TestCatboxKeepsProxyAndHashOn412: on Catbox's own 412 rejection the uploader
// must KEEP the proxy URL and userhash across retries — dropping the proxy
// retries from the runner's blocked datacenter IP and dropping the userhash
// retries anonymously, both of which guarantee another rejection.
func TestCatboxKeepsProxyAndHashOn412(t *testing.T) {
	prevReject := catboxRejectUntil
	catboxRejectUntil = time.Time{}
	clearTimedDisablesForTest()
	t.Cleanup(func() {
		clearTimedDisablesForTest()
		catboxRejectMu.Lock()
		catboxRejectUntil = prevReject
		catboxRejectMu.Unlock()
	})

	var proxyHits int32
	proxyServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&proxyHits, 1)
		w.WriteHeader(http.StatusPreconditionFailed)
		w.Write([]byte("Invalid uploader"))
	}))
	defer proxyServer.Close()

	tmpDir := t.TempDir()
	dummyFile := filepath.Join(tmpDir, "test.webp")
	if err := os.WriteFile(dummyFile, []byte("fake-image-bytes"), 0644); err != nil {
		t.Fatalf("failed to write dummy file: %v", err)
	}

	u := &CatboxUploader{
		client:   proxyServer.Client(),
		proxyURL: proxyServer.URL,
		userHash: "somehash",
	}

	_, err := u.Upload(dummyFile)
	if err == nil {
		t.Fatal("expected Upload to fail when every attempt 412s")
	}
	if u.proxyURL != proxyServer.URL {
		t.Errorf("proxyURL must be kept on 412, got %q", u.proxyURL)
	}
	if u.userHash != "somehash" {
		t.Errorf("userHash must be kept on 412, got %q", u.userHash)
	}
	if got := atomic.LoadInt32(&proxyHits); got != 4 {
		t.Errorf("expected 4 attempts through the proxy, got %d", got)
	}
}

type fakeErr struct{ s string }

func (e *fakeErr) Error() string { return e.s }
