package processnode

import (
	"net/http"
	"os"
	"testing"
)

func TestUploadgIsCFChallenge(t *testing.T) {
	cases := []struct {
		name   string
		status int
		header http.Header
		body   string
		want   bool
	}{
		{"cf-mitigated header", http.StatusForbidden, http.Header{"Cf-Mitigated": {"challenge"}}, "", true},
		{"turnstile body 200", http.StatusOK, nil, "<title>Just a moment...</title>", true},
		{"rate limit", http.StatusTooManyRequests, nil, `{"message":"slow down"}`, true},
		{"service unavailable", http.StatusServiceUnavailable, nil, "", true},
		{"normal json", http.StatusOK, nil, `{"status":"ok"}`, false},
		{"plain forbidden", http.StatusForbidden, nil, "<h1>Forbidden</h1>", false},
	}
	for _, tc := range cases {
		if got := uploadgIsCFChallenge(tc.status, tc.header, []byte(tc.body)); got != tc.want {
			t.Errorf("%s: got %v want %v", tc.name, got, tc.want)
		}
	}
}

func TestUploadgCFHelperScriptIsPresent(t *testing.T) {
	script := uploadgFindScript()
	if script == "" {
		t.Fatal("scripts/uploadg_cf.py not found from processnode package")
	}
	if _, err := os.Stat(script); err != nil {
		t.Fatalf("script %s: %v", script, err)
	}
}
