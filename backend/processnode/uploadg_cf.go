package processnode

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// uploadgCFTimeout bounds one Python helper invocation. The helper may need to
// harvest free proxies (~150s budget) and/or launch a Scrapling stealth
// browser, so this must exceed the helper's own internal budgets.
const uploadgCFTimeout = 300 * time.Second

type uploadgCFResult struct {
	OK        bool              `json:"ok"`
	Status    int               `json:"status"`
	Error     string            `json:"error"`
	CSRF      string            `json:"csrf"`
	Cookies   map[string]string `json:"cookies"`
	UserAgent string            `json:"user_agent"`
	Via       string            `json:"via"`
	Headers   map[string]string `json:"headers"`
	BodyB64   string            `json:"body_b64"`
	Proxy     string            `json:"proxy"`
	Token     string            `json:"token"`
}

func uploadgFindScript() string {
	var candidates []string
	if exe, err := os.Executable(); err == nil {
		dir := filepath.Dir(exe)
		candidates = append(candidates,
			filepath.Join(dir, "scripts", "uploadg_cf.py"),
			filepath.Join(dir, "backend", "scripts", "uploadg_cf.py"),
		)
	}
	candidates = append(candidates,
		filepath.Join("scripts", "uploadg_cf.py"),
		filepath.Join("backend", "scripts", "uploadg_cf.py"),
		filepath.Join("..", "scripts", "uploadg_cf.py"),
	)
	for _, c := range candidates {
		if _, err := os.Stat(c); err == nil {
			return c
		}
	}
	return ""
}

func uploadgFindPython() (string, []string) {
	for _, cand := range [][]string{{"python"}, {"python3"}, {"py", "-3"}} {
		if p, err := exec.LookPath(cand[0]); err == nil {
			return p, append([]string{}, cand[1:]...)
		}
	}
	return "", nil
}

func runUploadgCF(ctx context.Context, payload map[string]any) (*uploadgCFResult, error) {
	script := uploadgFindScript()
	if script == "" {
		return nil, fmt.Errorf("scripts/uploadg_cf.py not found")
	}
	py, pyArgs := uploadgFindPython()
	if py == "" {
		return nil, fmt.Errorf("python interpreter not found")
	}
	reqBytes, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}
	if ctx == nil {
		ctx = context.Background()
	}
	runCtx, cancel := context.WithTimeout(ctx, uploadgCFTimeout)
	defer cancel()
	args := append(append([]string{}, pyArgs...), script)
	cmd := exec.CommandContext(runCtx, py, args...)
	cmd.Stdin = bytes.NewReader(reqBytes)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	cmd.Env = append(os.Environ(), "PYTHONUNBUFFERED=1")
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if len(msg) > 600 {
			msg = msg[len(msg)-600:]
		}
		if msg != "" {
			return nil, fmt.Errorf("uploadg CF helper: %w: %s", err, msg)
		}
		return nil, fmt.Errorf("uploadg CF helper: %w", err)
	}
	out, parseErr := parseUploadgCFResult(stdout.Bytes())
	if parseErr != nil {
		return nil, fmt.Errorf("decode uploadg CF helper output: %w (stderr: %s)", parseErr, snippet(stderr.Bytes()))
	}
	if !out.OK {
		msg := out.Error
		if msg == "" {
			msg = "helper failed"
		}
		if st := strings.TrimSpace(stderr.String()); st != "" {
			if len(st) > 400 {
				st = st[len(st)-400:]
			}
			msg = msg + " (" + st + ")"
		}
		return out, fmt.Errorf("%s", msg)
	}
	return out, nil
}

// parseUploadgCFResult extracts the helper's JSON object from stdout. The
// Python helper prints diagnostics to stderr, but third-party modules (proxy
// pool / Scrapling / curl_cffi child processes) can still emit noise on stdout.
// Scanning lines from the end for the last valid JSON object with an "ok" field
// keeps the request working even when a stray noise line follows the JSON.
func parseUploadgCFResult(stdout []byte) (*uploadgCFResult, error) {
	text := strings.ReplaceAll(string(stdout), "\r\n", "\n")
	text = strings.ReplaceAll(text, "\r", "\n")
	lines := strings.Split(text, "\n")
	var lastErr error
	for i := len(lines) - 1; i >= 0; i-- {
		line := strings.TrimSpace(lines[i])
		if line == "" || line[0] != '{' {
			continue
		}
		var fields map[string]json.RawMessage
		if err := json.Unmarshal([]byte(line), &fields); err != nil {
			lastErr = err
			continue
		}
		if _, ok := fields["ok"]; !ok {
			continue
		}
		var out uploadgCFResult
		if err := json.Unmarshal([]byte(line), &out); err != nil {
			lastErr = err
			continue
		}
		return &out, nil
	}
	if lastErr != nil {
		return nil, fmt.Errorf("no valid helper JSON in stdout: %w", lastErr)
	}
	return nil, fmt.Errorf("no helper JSON object found in stdout: %s", snippet(stdout))
}

func uploadgIsCFChallenge(status int, header http.Header, body []byte) bool {
	if status == http.StatusTooManyRequests || status == http.StatusServiceUnavailable {
		return true
	}
	if header != nil && strings.Contains(strings.ToLower(header.Get("Cf-Mitigated")), "challenge") {
		return true
	}
	n := len(body)
	if n > 4096 {
		n = 4096
	}
	head := strings.ToLower(string(body[:n]))
	for _, marker := range []string{
		"just a moment", "challenge-platform", "cf-chl", "attention required",
		"checking your browser", "enable javascript", "cf-mitigated",
	} {
		if strings.Contains(head, marker) {
			return true
		}
	}
	return false
}

func uploadgMergeCookiesIntoJar(jar http.CookieJar, rawURL string, cookies map[string]string) {
	if jar == nil || len(cookies) == 0 {
		return
	}
	u, err := url.Parse(rawURL)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return
	}
	list := make([]*http.Cookie, 0, len(cookies))
	for name, value := range cookies {
		if name == "" || value == "" {
			continue
		}
		list = append(list, &http.Cookie{Name: name, Value: value, Path: "/"})
	}
	if len(list) > 0 {
		jar.SetCookies(u, list)
	}
}

func (c *uploadgClient) context() context.Context {
	if c.ctx != nil {
		return c.ctx
	}
	return context.Background()
}

func (c *uploadgClient) doViaCF(method, rawURL string, data []byte, headers map[string]string) (*http.Response, []byte, string, error) {
	clean := map[string]string{}
	for k, v := range headers {
		lk := strings.ToLower(k)
		if lk == "cookie" || lk == "user-agent" || lk == "accept-encoding" {
			continue
		}
		clean[k] = v
	}
	payload := map[string]any{
		"action":  "request",
		"method":  method,
		"url":     rawURL,
		"headers": clean,
		"timeout": 45,
	}
	if len(data) > 0 {
		payload["body_b64"] = base64.StdEncoding.EncodeToString(data)
	}
	res, err := runUploadgCF(c.context(), payload)
	if err != nil {
		return nil, nil, "", err
	}
	body, derr := base64.StdEncoding.DecodeString(res.BodyB64)
	if derr != nil {
		return nil, nil, "", fmt.Errorf("decode uploadg CF body: %w", derr)
	}
	if res.UserAgent != "" {
		c.ua = res.UserAgent
	}
	if res.CSRF != "" {
		c.csrf = res.CSRF
	}
	if c.client != nil {
		uploadgMergeCookiesIntoJar(c.client.Jar, rawURL, res.Cookies)
	}
	hdr := make(http.Header, len(res.Headers))
	for k, v := range res.Headers {
		hdr.Set(k, v)
	}
	status := res.Status
	if status == 0 {
		status = http.StatusBadGateway
	}
	resp := &http.Response{
		StatusCode: status,
		Status:     fmt.Sprintf("%d %s", status, http.StatusText(status)),
		Header:     hdr,
		Body:       io.NopCloser(bytes.NewReader(body)),
	}
	return resp, body, res.Via, nil
}

// uploadgTurnstileMu serializes Turnstile solving: each solve launches a
// headed Chrome window (~35-40s), so concurrent workers must not spawn a
// browser fleet at once.
var uploadgTurnstileMu sync.Mutex

// uploadgGetTurnstileToken mints a Cloudflare Turnstile token for the
// share-gate sitekey through the Python helper's headed Playwright browser.
// Uploadg's /share-gate/verify requires one (HTTP 422 turnstile_required).
func uploadgGetTurnstileToken(ctx context.Context, sitekey string) (string, error) {
	sitekey = strings.TrimSpace(sitekey)
	if sitekey == "" {
		return "", fmt.Errorf("turnstile sitekey missing")
	}
	uploadgTurnstileMu.Lock()
	defer uploadgTurnstileMu.Unlock()
	res, err := runUploadgCF(ctx, map[string]any{
		"action":  "turnstile",
		"sitekey": sitekey,
		"url":     "https://uploadg.com/",
		"timeout": 90,
	})
	if err != nil {
		return "", err
	}
	token := strings.TrimSpace(res.Token)
	if token == "" {
		return "", fmt.Errorf("turnstile helper returned no token")
	}
	return token, nil
}

func uploadgGetProxy(ctx context.Context, targetURL string) (string, error) {
	res, err := runUploadgCF(ctx, map[string]any{
		"action":  "proxy",
		"url":     targetURL,
		"timeout": 45,
	})
	if err != nil {
		return "", err
	}
	if strings.TrimSpace(res.Proxy) == "" {
		return "", fmt.Errorf("proxy helper returned no proxy")
	}
	return res.Proxy, nil
}

func uploadgReportProxy(ctx context.Context, proxy, targetURL string, ok bool, latencyMs int) {
	_, _ = runUploadgCF(ctx, map[string]any{
		"action":     "report",
		"proxy":      proxy,
		"url":        targetURL,
		"ok":         ok,
		"latency_ms": latencyMs,
	})
}
