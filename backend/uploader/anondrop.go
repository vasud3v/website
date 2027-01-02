package uploader

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/teacat/chaturbate-dvr/server"
)

// AnonDropHost is the journal host name for a recording archived on AnonDrop.
//
// AnonDrop's free tier is unlimited anonymous storage/transfer with no file
// size cap and no daily quota; the classic upload API is free and needs no
// paid plan. Uploads are chunked (the site's own client uses 9 MiB chunks,
// up to 6 in parallel), and the resulting page link resolves to a direct,
// Range-capable byte-exact download. That makes it a machine-downloadable
// master host — the processor pulls the master back from the page link and
// verifies the recorded file hash before fan-out.
const AnonDropHost = "AnonDrop"

const (
	anonDropRequestTimeout = 30 * time.Minute
)

// Chunking parameters mirror the public site's uploader (9 MiB chunks, raw
// application/octet-stream bodies, POST /uploadchunk with chunk_index and
// size query params, then GET /endupload?session_hash=...&size=...). They are
// vars so unit tests can exercise multiple chunks without 20 MiB fixtures.
var (
	anonDropChunkSize int64 = 9 * 1024 * 1024
	anonDropParallel        = 4
	// A single 5xx chunk response from the origin under parallel load is
	// common on multi-GB masters (observed: "chunk 65 HTTP 500"). Retry the
	// same chunk longer before abandoning a multi-minute upload.
	anonDropAttempts = 8
	anonDropBackoff         = 2 * time.Second
)

// anonDropBase is a var so tests can point it at an httptest server.
var anonDropBase = "https://anondrop.net"

var (
	anonDropLinkRe     = `https?://[^/\s"'<>]+/[A-Za-z0-9]+`
	anonDropRegisterRe = regexp.MustCompile(`localStorage\.setItem\('userkey',\s*'([A-Za-z0-9_-]+)'\)`)
	anonDropSessionRe  = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)

	anonDropKeyMu     sync.Mutex
	anonDropCachedKey string

	anonDropUploadRR atomic.Uint64

	anonDropBadKeysMu sync.Mutex
	anonDropBadKeys   = map[string]time.Time{}
)

// AnonDropUploader uploads a recording through AnonDrop's chunked upload API
// and returns its public page link (the processor resolves the direct file
// link from that page at download time).
type AnonDropUploader struct {
	client         *http.Client
	mu             sync.Mutex
	key            string
	lastAccountKey string
}

// LastAccountKey returns the fingerprint of the AnonDrop account that served
// the most recent successful upload.
func (u *AnonDropUploader) LastAccountKey() string {
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.lastAccountKey
}

// AnonDropKeys returns the configured AnonDrop user keys (ANONDROP_KEYS,
// comma/semicolon/whitespace separated, followed by ANONDROP_KEY for backward
// compatibility), deduplicated in order.
func AnonDropKeys() []string {
	var out []string
	seen := map[string]bool{}
	for _, raw := range []string{os.Getenv("ANONDROP_KEYS"), os.Getenv("ANONDROP_KEY")} {
		for _, k := range strings.FieldsFunc(raw, func(r rune) bool {
			return r == ',' || r == ';' || r == '\n' || r == '\r' || r == ' ' || r == '\t'
		}) {
			k = strings.TrimSpace(k)
			if k == "" || seen[k] {
				continue
			}
			seen[k] = true
			out = append(out, k)
		}
	}
	return out
}

// nextUploadKey picks the next configured account in a process-wide round
// robin, or falls back to the single legacy/auto-registered key.
func (u *AnonDropUploader) nextUploadKey() (string, error) {
	keys := AnonDropKeys()
	if len(keys) > 0 {
		n := anonDropUploadRR.Add(1) - 1
		return keys[int(n)%len(keys)], nil
	}
	return u.AnonDropKey()
}

// NewAnonDropUploader creates an AnonDrop uploader with a connection pool
// sized for parallel chunk uploads.
func NewAnonDropUploader() *AnonDropUploader {
	return &AnonDropUploader{
		client: &http.Client{
			Timeout: 0,
			Transport: &http.Transport{
				MaxIdleConns:          32,
				MaxIdleConnsPerHost:   16,
				IdleConnTimeout:       90 * time.Second,
				DisableCompression:    true,
				TLSHandshakeTimeout:   30 * time.Second,
				ResponseHeaderTimeout: 120 * time.Second,
				DialContext:           (&net.Dialer{Timeout: 30 * time.Second}).DialContext,
			},
		},
	}
}

// Configured reports whether the host is enabled. AnonDrop needs no API key
// (a user key is registered automatically on first use), so this stays true
// unless the operator explicitly disables the tier.
func (u *AnonDropUploader) Configured() bool {
	return strings.TrimSpace(os.Getenv("ANONDROP_DISABLED")) != "1" && !isGloballyDisabled(AnonDropHost)
}

// anonDropBaseURL returns the trimmed API base.
func anonDropBaseURL() string {
	return strings.TrimRight(strings.TrimSpace(anonDropBase), "/")
}

// AnonDropKey returns the AnonDrop user key. Priority: ANONDROP_KEY env,
// process cache, fleet-wide published key, then a freshly registered key
// published first-wins so the processor can delete the transfer copy later.
func (u *AnonDropUploader) AnonDropKey() (string, error) {
	if k := strings.TrimSpace(os.Getenv("ANONDROP_KEY")); k != "" {
		return k, nil
	}
	u.mu.Lock()
	if k := strings.TrimSpace(u.key); k != "" {
		u.mu.Unlock()
		return k, nil
	}
	u.mu.Unlock()

	anonDropKeyMu.Lock()
	defer anonDropKeyMu.Unlock()
	if anonDropCachedKey != "" {
		u.mu.Lock()
		u.key = anonDropCachedKey
		u.mu.Unlock()
		return anonDropCachedKey, nil
	}
	if shared := strings.TrimSpace(server.LoadAnonDropKey()); shared != "" {
		anonDropCachedKey = shared
		u.mu.Lock()
		u.key = shared
		u.mu.Unlock()
		return shared, nil
	}

	// Register a new user key: GET /register returns a tiny HTML page with the
	// localStorage userkey value.
	req, err := http.NewRequest(http.MethodGet, anonDropBaseURL()+"/register", nil)
	if err != nil {
		return "", fmt.Errorf("anondrop register: %w", err)
	}
	req.Header.Set("User-Agent", defaultUserAgent)
	resp, err := u.request(req)
	if err != nil {
		return "", fmt.Errorf("anondrop register: %w", err)
	}
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("anondrop register: HTTP %d: %s", resp.StatusCode, snippet(body))
	}
	tok := ""
	if m := anonDropRegisterRe.FindSubmatch(body); len(m) >= 2 {
		tok = strings.TrimSpace(string(m[1]))
	}
	if tok == "" {
		// Tolerate small markup changes while still requiring a token-shaped key.
		if m := regexp.MustCompile(`userkey[^A-Za-z0-9]+([A-Za-z0-9_-]{8,})`).FindSubmatch(body); len(m) >= 2 {
			tok = string(m[1])
		}
	}
	if tok == "" {
		return "", fmt.Errorf("anondrop register: could not parse user key from response")
	}
	if effective, perr := server.PublishAnonDropKey(tok); perr == nil && strings.TrimSpace(effective) != "" {
		tok = effective
	}
	anonDropCachedKey = tok
	u.mu.Lock()
	u.key = tok
	u.mu.Unlock()
	return tok, nil
}

func markAnonDropKeyBad(key string, cooldown time.Duration) {
	if key == "" {
		return
	}
	if cooldown <= 0 {
		cooldown = 10 * time.Minute
	}
	anonDropBadKeysMu.Lock()
	anonDropBadKeys[key] = time.Now().Add(cooldown)
	anonDropBadKeysMu.Unlock()
}

func anonDropKeyHealthy(key string) bool {
	anonDropBadKeysMu.Lock()
	until, ok := anonDropBadKeys[key]
	anonDropBadKeysMu.Unlock()
	return !ok || !until.After(time.Now())
}

// anonDropAuthError marks a failure where every configured AnonDrop key was
// rejected (or rate-limited). It is deliberately NOT counted toward the
// host-wide probation streak: the host may be healthy, only the credentials
// are bad — a single bad key must never arm a fleet-wide 30-minute backoff.
type anonDropAuthError struct{ msg string }

func (e *anonDropAuthError) Error() string { return e.msg }

// anonDropInvalidKeyResponse recognises AnonDrop's rejected-key responses.
// The provider answers 400 {"msg":"Invalid key"} (observed 2027-01-01) as well
// as the usual 401/403, so status alone is not enough.
func anonDropInvalidKeyResponse(status int, body []byte) bool {
	if status == http.StatusUnauthorized || status == http.StatusForbidden {
		return true
	}
	if status == http.StatusBadRequest || status == http.StatusUnprocessableEntity {
		lower := strings.ToLower(string(body))
		return strings.Contains(lower, "invalid key") || strings.Contains(lower, "invalid_key") || strings.Contains(lower, "unauthorized")
	}
	return false
}

// uploadKeyCandidates returns keys in round-robin order, healthy keys first.
// With no ANONDROP_KEYS/ANONDROP_KEY configured it falls back to the single
// legacy/auto-registered key.
func (u *AnonDropUploader) uploadKeyCandidates() ([]string, error) {
	keys := AnonDropKeys()
	if len(keys) == 0 {
		k, err := u.AnonDropKey()
		if err != nil {
			return nil, err
		}
		return []string{k}, nil
	}
	start := int(anonDropUploadRR.Add(1)-1) % len(keys)
	rotated := make([]string, 0, len(keys))
	for i := 0; i < len(keys); i++ {
		rotated = append(rotated, keys[(start+i)%len(keys)])
	}
	healthy := make([]string, 0, len(rotated))
	unhealthy := make([]string, 0)
	for _, k := range rotated {
		if anonDropKeyHealthy(k) {
			healthy = append(healthy, k)
		} else {
			unhealthy = append(unhealthy, k)
		}
	}
	if len(healthy) == 0 {
		return rotated, nil
	}
	return append(healthy, unhealthy...), nil
}

// Upload is the non-progress convenience wrapper.
func (u *AnonDropUploader) Upload(filePath string) (string, error) {
	return u.UploadWithProgress(filePath, nil)
}

// UploadWithProgress uploads filePath in chunks and returns the AnonDrop page
// link (https://anondrop.net/<id>). The direct Range-capable file URL is
// resolved by the processor at download time.
func (u *AnonDropUploader) UploadWithProgress(filePath string, progress ProgressFunc) (link string, err error) {
	if !u.Configured() {
		return "", fmt.Errorf("anondrop: disabled")
	}
	release, ok := acquireHostSem(AnonDropHost)
	if !ok {
		return "", fmt.Errorf("anondrop: upload slot busy — host saturated, skipped this attempt (deadline exceeded)")
	}
	defer release()

	fi, err := os.Stat(filePath)
	if err != nil {
		return "", fmt.Errorf("anondrop: stat file: %w", err)
	}
	size := fi.Size()
	if size <= 0 {
		return "", fmt.Errorf("anondrop: empty file cannot be uploaded")
	}
	if perr := checkProbationHost(AnonDropHost); perr != nil {
		return "", perr
	}
	defer func() {
		if err != nil {
			// Rejected credentials are per-key, not a host failure: retrying
			// the host-wide probation here is what armed a 30-minute fleet
			// backoff from a single bad key (observed 2027-01-01).
			var aerr *anonDropAuthError
			if !errors.As(err, &aerr) {
				recordProbationFailure(AnonDropHost, err)
			}
		} else if link != "" {
			recordProbationSuccess(AnonDropHost)
		}
	}()
	name := filepath.Base(filePath)

	candidates, err := u.uploadKeyCandidates()
	if err != nil {
		return "", fmt.Errorf("anondrop: %w", err)
	}
	var key, session string
	var initErr error
	authRejected := 0
	rateLimited := 0
	for _, cand := range candidates {
		initURL := anonDropBaseURL() + "/initiateupload?key=" + url.QueryEscape(cand) +
			"&filename=" + url.QueryEscape(name)
		req, reqErr := http.NewRequest(http.MethodGet, initURL, nil)
		if reqErr != nil {
			initErr = fmt.Errorf("anondrop: initiate: %w", reqErr)
			continue
		}
		req.Header.Set("User-Agent", defaultUserAgent)
		resp, respErr := u.request(req)
		if respErr != nil {
			initErr = fmt.Errorf("anondrop: initiate: %w", respErr)
			continue
		}
		initBody, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			if anonDropInvalidKeyResponse(resp.StatusCode, initBody) {
				// Bad key: park it for a while so the next upload starts on a
				// healthy key, and try the remaining keys.
				markAnonDropKeyBad(cand, 30*time.Minute)
				authRejected++
				initErr = fmt.Errorf("anondrop: initiate HTTP %d: %s", resp.StatusCode, snippet(initBody))
				continue
			}
			if resp.StatusCode == http.StatusTooManyRequests {
				markAnonDropKeyBad(cand, 5*time.Minute)
				rateLimited++
			}
			initErr = fmt.Errorf("anondrop: initiate HTTP %d: %s", resp.StatusCode, snippet(initBody))
			continue
		}
		sess := strings.TrimSpace(string(initBody))
		if !anonDropSessionRe.MatchString(sess) {
			initErr = fmt.Errorf("anondrop: initiate returned no session hash: %s", snippet(initBody))
			continue
		}
		key = cand
		session = sess
		break
	}
	if session == "" {
		if authRejected > 0 && authRejected == len(candidates) {
			return "", &anonDropAuthError{msg: fmt.Sprintf("anondrop: all %d configured keys rejected (Invalid key) — rotate ANONDROP_KEYS", authRejected)}
		}
		if rateLimited > 0 && rateLimited == len(candidates) {
			return "", &anonDropAuthError{msg: fmt.Sprintf("anondrop: all %d configured keys rate-limited (HTTP 429) — backing off", rateLimited)}
		}
		if initErr == nil {
			initErr = fmt.Errorf("anondrop: initiate failed for all keys")
		}
		return "", initErr
	}
	selectedKey := key
	var req *http.Request
	var resp *http.Response

	// 2. upload chunks in parallel (raw octet-stream, 9 MiB each)
	file, err := os.Open(filePath)
	if err != nil {
		return "", fmt.Errorf("anondrop: open file: %w", err)
	}
	defer file.Close()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	totalChunks := int((size + anonDropChunkSize - 1) / anonDropChunkSize)
	workers := anonDropParallel
	if totalChunks < workers {
		workers = totalChunks
	}

	var next int64 = -1
	var completedBytes int64
	var firstErr error
	var errMu sync.Mutex
	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				if ctx.Err() != nil {
					return
				}
				idx := int(atomic.AddInt64(&next, 1))
				if idx >= totalChunks {
					return
				}
				start := int64(idx) * anonDropChunkSize
				length := int64(anonDropChunkSize)
				if start+length > size {
					length = size - start
				}
				if uerr := u.uploadChunk(ctx, session, file, idx, start, length); uerr != nil {
					errMu.Lock()
					if firstErr == nil {
						firstErr = uerr
						cancel()
					}
					errMu.Unlock()
					return
				}
				done := atomic.AddInt64(&completedBytes, length)
				if progress != nil {
					progress(AnonDropHost, done, size)
				}
			}
		}()
	}
	wg.Wait()
	if firstErr != nil {
		return "", firstErr
	}

	// 3. finalize
	endURL := anonDropBaseURL() + "/endupload?session_hash=" + url.QueryEscape(session) +
		"&size=" + strconv.FormatInt(size, 10)
	req, err = http.NewRequest(http.MethodGet, endURL, nil)
	if err != nil {
		return "", fmt.Errorf("anondrop: endupload: %w", err)
	}
	req.Header.Set("User-Agent", defaultUserAgent)
	resp, err = u.request(req)
	if err != nil {
		return "", fmt.Errorf("anondrop: endupload: %w", err)
	}
	endBody, _ := io.ReadAll(io.LimitReader(resp.Body, 32<<10))
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden || resp.StatusCode == http.StatusTooManyRequests {
			markAnonDropKeyBad(selectedKey, 0)
		}
		return "", fmt.Errorf("anondrop: endupload HTTP %d: %s", resp.StatusCode, snippet(endBody))
	}
	link = parseAnonDropLink(endBody)
	if link == "" {
		return "", fmt.Errorf("anondrop: endupload returned no file link: %s", snippet(endBody))
	}
	if issued := strings.TrimSpace(resp.Header.Get("X-Account-Key")); issued != "" && len(AnonDropKeys()) == 0 {
		anonDropKeyMu.Lock()
		if anonDropCachedKey == "" {
			anonDropCachedKey = issued
		}
		anonDropKeyMu.Unlock()
		if effective, perr := server.PublishAnonDropKey(issued); perr == nil && effective != "" {
			issued = effective
		}
		u.mu.Lock()
		u.key = issued
		u.mu.Unlock()
		selectedKey = issued
	}
	if verr := verifyMasterUploadLink(AnonDropHost, link, size); verr != nil {
		return "", fmt.Errorf("anondrop: post-upload verify failed: %w", verr)
	}
	u.mu.Lock()
	u.lastAccountKey = MasterAccountKey("anondrop", selectedKey)
	u.mu.Unlock()
	if progress != nil {
		progress(AnonDropHost, size, size)
	}
	return link, nil
}

// request runs req with a generous per-request timeout.
func (u *AnonDropUploader) request(req *http.Request) (*http.Response, error) {
	ctx, cancel := context.WithTimeout(req.Context(), anonDropRequestTimeout)
	req = req.WithContext(ctx)
	resp, err := u.client.Do(req)
	if err != nil {
		cancel()
		return nil, err
	}
	// Wrap the body so the context is cancelled when the body closes.
	resp.Body = &cancelOnCloseBody{ReadCloser: resp.Body, cancel: cancel}
	return resp, nil
}

type cancelOnCloseBody struct {
	io.ReadCloser
	cancel context.CancelFunc
}

func (c *cancelOnCloseBody) Close() error {
	err := c.ReadCloser.Close()
	c.cancel()
	return err
}

// uploadChunk uploads one range of the file, retrying transient failures.
func (u *AnonDropUploader) uploadChunk(ctx context.Context, session string, file *os.File, index int, start, length int64) error {
	endpoint := anonDropBaseURL() + "/uploadchunk?session_hash=" + url.QueryEscape(session) +
		"&chunk_index=" + strconv.Itoa(index) +
		"&size=" + strconv.FormatInt(length, 10)

	var lastErr error
	for attempt := 1; attempt <= anonDropAttempts; attempt++ {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		chunkCtx, cancel := context.WithTimeout(ctx, anonDropRequestTimeout)
		body := io.NewSectionReader(file, start, length)
		req, err := http.NewRequestWithContext(chunkCtx, http.MethodPost, endpoint, body)
		if err != nil {
			cancel()
			return fmt.Errorf("anondrop: chunk %d: %w", index, err)
		}
		req.ContentLength = length
		req.Header.Set("User-Agent", defaultUserAgent)
		req.Header.Set("Content-Type", "application/octet-stream")
		resp, err := u.client.Do(req)
		if err != nil {
			cancel()
			lastErr = fmt.Errorf("anondrop: chunk %d: %w", index, err)
		} else {
			b, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
			resp.Body.Close()
			cancel()
			if resp.StatusCode == http.StatusOK {
				return nil
			}
			lastErr = fmt.Errorf("anondrop: chunk %d HTTP %d: %s", index, resp.StatusCode, snippet(b))
			// Permanent client errors are not worth retrying.
			if resp.StatusCode >= 400 && resp.StatusCode < 500 && resp.StatusCode != http.StatusTooManyRequests && resp.StatusCode != http.StatusRequestTimeout {
				return lastErr
			}
		}
		if attempt == anonDropAttempts {
			break
		}
		delay := anonDropBackoff * time.Duration(1<<uint(attempt-1))
		if delay > 30*time.Second {
			delay = 30 * time.Second
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(delay):
		}
	}
	if lastErr == nil {
		lastErr = fmt.Errorf("anondrop: chunk %d failed", index)
	}
	return lastErr
}

// parseAnonDropLink extracts the public page link from /endupload's HTML
// response ("File Link: <a href='https://anondrop.net/<id>'>...").
func parseAnonDropLink(body []byte) string {
	text := string(body)
	if m := regexp.MustCompile(`href=['"](https?://[^'"]+)['"]`).FindStringSubmatch(text); len(m) >= 2 {
		if link := strings.TrimSpace(strings.TrimSuffix(m[1], "/")); link != "" {
			return link
		}
	}
	if m := regexp.MustCompile(anonDropLinkRe).FindString(text); m != "" {
		return strings.TrimSuffix(m, "/")
	}
	return ""
}

// AnonDropFileIDFromURL returns the file id (the first path segment) from an
// AnonDrop page or direct link.
func AnonDropFileIDFromURL(link string) string {
	u, err := url.Parse(strings.TrimSpace(link))
	if err != nil || u.Host == "" {
		return ""
	}
	host := strings.ToLower(u.Hostname())
	baseHost := ""
	if bu, berr := url.Parse(anonDropBaseURL()); berr == nil {
		baseHost = strings.ToLower(bu.Hostname())
	}
	if host != baseHost && host != "anondrop.net" && !strings.HasSuffix(host, ".anondrop.net") {
		return ""
	}
	parts := strings.Split(strings.Trim(u.Path, "/"), "/")
	if len(parts) == 0 {
		return ""
	}
	id := strings.TrimSpace(parts[0])
	if id == "" {
		return ""
	}
	for _, r := range id {
		if (r < 'a' || r > 'z') && (r < 'A' || r > 'Z') && (r < '0' || r > '9') {
			return ""
		}
	}
	return id
}

// DeleteLink deletes a file previously uploaded under any configured AnonDrop key.
func (u *AnonDropUploader) DeleteLink(link string) error {
	return u.DeleteLinkWithAccount(link, "")
}

// DeleteLinkWithAccount deletes link preferring the key matching accountKey
// (the journaled uploader fingerprint), then falling back through the other
// configured keys so multi-key fleets delete with the owning account.
func (u *AnonDropUploader) DeleteLinkWithAccount(link, accountKey string) error {
	id := AnonDropFileIDFromURL(link)
	if id == "" {
		return fmt.Errorf("anondrop: unrecognized link: %s", link)
	}
	keys := AnonDropKeys()
	if len(keys) == 0 {
		k, err := u.AnonDropKey()
		if err != nil {
			return fmt.Errorf("anondrop delete: %w", err)
		}
		keys = []string{k}
	}
	ordered := make([]string, 0, len(keys))
	if accountKey != "" {
		for _, k := range keys {
			if MasterAccountKey("anondrop", k) == accountKey {
				ordered = append(ordered, k)
				break
			}
		}
	}
	for _, k := range keys {
		found := false
		for _, o := range ordered {
			if o == k {
				found = true
				break
			}
		}
		if !found {
			ordered = append(ordered, k)
		}
	}
	if shared := strings.TrimSpace(server.LoadAnonDropKey()); shared != "" {
		found := false
		for _, o := range ordered {
			if o == shared {
				found = true
				break
			}
		}
		if !found {
			ordered = append(ordered, shared)
		}
	}
	var lastErr error
	for _, key := range ordered {
		if err := u.deleteWithKey(id, key); err == nil {
			return nil
		} else {
			lastErr = err
		}
	}
	if lastErr == nil {
		lastErr = fmt.Errorf("no AnonDrop key available")
	}
	return lastErr
}

func (u *AnonDropUploader) deleteWithKey(id, key string) error {
	endpoint := anonDropBaseURL() + "/delete/" + url.PathEscape(id) + "?key=" + url.QueryEscape(key)
	req, err := http.NewRequest(http.MethodPost, endpoint, nil)
	if err != nil {
		return fmt.Errorf("anondrop delete: %w", err)
	}
	req.Header.Set("User-Agent", defaultUserAgent)
	resp, err := u.request(req)
	if err != nil {
		return fmt.Errorf("anondrop delete: %w", err)
	}
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("anondrop delete HTTP %d: %s", resp.StatusCode, snippet(body))
	}
	return nil
}
