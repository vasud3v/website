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

func TestUploadgTurnstileRequired(t *testing.T) {
	cases := []struct {
		name     string
		status   int
		body     string
		wantSite string
		want     bool
	}{
		{
			"verify 422 turnstile_required",
			http.StatusUnprocessableEntity,
			`{"verified":false,"status":"error","code":"turnstile_required","message":"Additional human verification is required.","requireTurnstile":true,"turnstileSiteKey":"0x4AAAAAACnsgYB1vR5jbvjN"}`,
			"0x4AAAAAACnsgYB1vR5jbvjN",
			true,
		},
		{
			"nested challenge sitekey",
			http.StatusUnprocessableEntity,
			`{"code":"turnstile_required","challenge":{"requireTurnstile":true,"turnstileSiteKey":"0xKEY"}}`,
			"0xKEY",
			true,
		},
		{"other 422", http.StatusUnprocessableEntity, `{"code":"validation_failed"}`, "", false},
		{"200 verify ok", http.StatusOK, `{"verified":true}`, "", false},
		{"non-json 422", http.StatusUnprocessableEntity, `<html>nope</html>`, "", false},
	}
	for _, tc := range cases {
		site, got := uploadgTurnstileRequired(tc.status, []byte(tc.body))
		if got != tc.want || site != tc.wantSite {
			t.Errorf("%s: got (%q,%v) want (%q,%v)", tc.name, site, got, tc.wantSite, tc.want)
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

func TestParseUploadgCFResultToleratesStdoutNoise(t *testing.T) {
	cases := []string{
		"{\"ok\":true,\"status\":200,\"via\":\"curl_cffi\"}\n",
		"proxy startup noise\n{\"ok\":true,\"status\":200,\"via\":\"proxy\"}\n[proxy] trailing line\n",
		"\r\n{\"ok\":false,\"error\":\"blocked\",\"status\":0}\r\n",
	}
	for i, raw := range cases {
		out, err := parseUploadgCFResult([]byte(raw))
		if err != nil {
			t.Fatalf("case %d: %v", i, err)
		}
		if out == nil {
			t.Fatalf("case %d: nil result", i)
		}
	}
	out, err := parseUploadgCFResult([]byte("{\"ok\":true,\"status\":200}\n{\"ok\":true,\"status\":204,\"via\":\"last\"}\nnoise\n"))
	if err != nil || out.Status != 204 {
		t.Fatalf("expected last valid JSON, got %+v err=%v", out, err)
	}
	if _, err := parseUploadgCFResult([]byte("not json at all\n")); err == nil {
		t.Fatal("expected error for non-JSON stdout")
	}
}
