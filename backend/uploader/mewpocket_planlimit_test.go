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

func TestMewPocketCFPlanLimitDetection(t *testing.T) {
	body := []byte(`<!DOCTYPE html><html><head><title>This website has been temporarily rate limited | mew-pocket.de5.net | Cloudflare</title></head><body>Error 1027 ... https://developers.cloudflare.com/workers/about/limits/#number-of-requests-limit</body></html>`)
	if !mewPocketCFPlanLimit(http.StatusTooManyRequests, body) {
		t.Fatal("expected Error 1027 429 body to be detected")
	}
	if mewPocketCFPlanLimit(http.StatusTooManyRequests, []byte(`{"error":"generic"}`)) {
		t.Fatal("generic 429 must not be treated as Workers plan limit")
	}
	if mewPocketCFPlanLimit(http.StatusOK, body) {
		t.Fatal("status 200 must not match")
	}
	if d := mewPocketPlanLimitCooldown(); d < 30*time.Minute {
		t.Fatalf("cooldown = %v, want >= 30m", d)
	}
}

func TestMewPocketError1027BacksOffAndTruncatesLog(t *testing.T) {
	ClearHostBackoff("MewPocket")
	t.Cleanup(func() { ClearHostBackoff("MewPocket") })
	body := "<!DOCTYPE html><html><head><title>This website has been temporarily rate limited | mew-pocket.de5.net | Cloudflare</title></head><body>Error 1027 " + strings.Repeat("x", 100000) + "</body></html>"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = w.Write([]byte(body))
	}))
	defer srv.Close()

	u := NewMewPocketUploader()
	u.base = srv.URL
	u.userHash = "uh-test"
	u.token = ""
	u.client = srv.Client()
	path := filepath.Join(t.TempDir(), "small.jpg")
	if err := os.WriteFile(path, []byte("hello"), 0o644); err != nil {
		t.Fatal(err)
	}
	_, err := u.uploadOnce(path)
	if err == nil {
		t.Fatal("expected error from 429 plan limit")
	}
	if !strings.Contains(err.Error(), "Cloudflare Workers daily request limit") {
		t.Fatalf("error = %v, want Workers limit message", err)
	}
	if len(err.Error()) > 500 || strings.Contains(err.Error(), "<!DOCTYPE") {
		t.Fatalf("error log should be truncated, got len=%d", len(err.Error()))
	}
	if !isHostTimedOut("MewPocket") {
		t.Fatal("MewPocket must be timed out after Error 1027")
	}
	if err2 := u.getJSON(t.Context(), "/api/config", nil); err2 == nil || !strings.Contains(err2.Error(), "backed off") {
		t.Fatalf("second call must skip backed-off host, got %v", err2)
	}
}
