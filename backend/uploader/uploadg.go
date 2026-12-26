package uploader

import (
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/teacat/chaturbate-dvr/server"
)

// uploadgAPIBase is a var so tests can point it at a fake server.
//
// Uploadg (uploadg.com) is the fleet's primary MASTER-ARCHIVE host: their
// WJunction thread and account settings state free accounts get 999 TB of
// storage with no file expiry and no deletion policy — verified live
// 2026-12-15: upload via POST /api/v1/uploads (Bearer token) returned a
// Drive entry with our sha256, and /api/v1/file-entries/{id}/shareable-link
// created a public link with "expires_at": null (never expires).
//
// Master hosts are ARCHIVE-only: their links are journaled but never shown
// on the site (they are file-host download pages, not players). See
// MastersUpload in masters.go.
//
// Auth: Authorization: Bearer <token> where the token is the
// "id|secret" string from uploadg.com/account-settings (env UPLOADG_TOKEN).
// The API spec requires honoring 429 + Retry-After; the shared
// isUploadRateLimited classifier already does.
var uploadgAPIBase = "https://uploadg.com/api/v1"

// UploadgUploader uploads master-archive copies to uploadg.com.
//
// One uploader may hold SEVERAL accounts' tokens ("id|secret", comma separated
// in UPLOADG_TOKEN / UPLOADG_TOKENS). The daily API download quota and the
// pending-upload buffer are per account, so uploads round-robin across tokens
// and a credential rejected (401/403) rotates to the next one instead of
// failing the upload outright.
type UploadgUploader struct {
	mu             sync.Mutex
	tokens         []string
	idx            int
	token          string // active token (kept in sync with tokens[idx] for the call sites)
	lastAccountKey string
	client         *http.Client
}

// LastAccountKey returns the account fingerprint of the most recent successful
// upload. The journal records it so the processor can use the owning token
// directly and the quota ledger can attribute downloads.
func (u *UploadgUploader) LastAccountKey() string {
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.lastAccountKey
}

// uploadgUploadRR is a PROCESS-WIDE round-robin cursor. Recording nodes build a
// fresh MastersUploader (and therefore a fresh UploadgUploader with idx=0) for
// every recording, so a per-instance cursor always picked the same account and
// the extra Uploadg accounts never received a single upload. A shared counter
// makes consecutive uploads spread across every configured account regardless
// of which uploader instance serves them.
var uploadgUploadRR atomic.Uint64

// rotateUploadToken advances the round-robin cursor and RETURNS the token the
// caller must use for its whole upload. The token is pinned by the caller (not
// read from u.token mid-flight): two concurrent uploads on one uploader used to
// race — one rotated the token while the other was between its upload and its
// shareable-link call, so the link was requested from the wrong account.
func (u *UploadgUploader) rotateUploadToken() string {
	u.mu.Lock()
	defer u.mu.Unlock()
	if len(u.tokens) == 0 {
		return ""
	}
	if len(u.tokens) > 1 {
		n := uploadgUploadRR.Add(1)
		u.idx = int(n % uint64(len(u.tokens)))
	}
	u.token = u.tokens[u.idx]
	return u.token
}

// isUploadgAccountContentionError reports whether err is Uploadg's
// per-account concurrency/buffer rejection:
//
//	422 "Pending resumable upload buffer limit (10 GB)" — this account's
//	    pending-TUS buffer is full; another account can take the upload now.
//	423 "Another resumable upload is starting" — this account already has a
//	    resumable create in flight.
//
// With several accounts configured the uploader rotates to the next account
// instead of waiting minutes on a saturated one.
func isUploadgAccountContentionError(err error) bool {
	if err == nil {
		return false
	}
	m := strings.ToLower(err.Error())
	return strings.Contains(m, "status 422") ||
		strings.Contains(m, "status 423") ||
		strings.Contains(m, "pending resumable upload buffer limit") ||
		strings.Contains(m, "another resumable upload is starting")
}

// nextToken returns the account token after prev (wrapping). ok is false when
// there is only one configured account.
func (u *UploadgUploader) nextToken(prev string) (string, bool) {
	u.mu.Lock()
	defer u.mu.Unlock()
	if len(u.tokens) < 2 {
		return "", false
	}
	idx := u.idx
	for i, t := range u.tokens {
		if t == prev {
			idx = i
			break
		}
	}
	u.idx = (idx + 1) % len(u.tokens)
	u.token = u.tokens[u.idx]
	return u.token, true
}

// tokenCount reports how many accounts the uploader holds.
func (u *UploadgUploader) tokenCount() int {
	u.mu.Lock()
	defer u.mu.Unlock()
	return len(u.tokens)
}

// NewUploadgUploader creates a new Uploadg uploader instance.
func NewUploadgUploader(token string) *UploadgUploader {
	tokens := parseUploadgTokenList(token)
	if len(tokens) == 0 {
		tokens = UploadgTokens()
	}
	active := ""
	if len(tokens) > 0 {
		active = tokens[0]
	}
	return &UploadgUploader{
		tokens: tokens,
		token:  active,
		client: &http.Client{
			Timeout: 120 * time.Minute,
			Transport: &http.Transport{
				MaxIdleConns:        100,
				MaxIdleConnsPerHost: 100,
				IdleConnTimeout:     90 * time.Second,
				DisableCompression:  true,
				DialContext:         (&net.Dialer{Timeout: 30 * time.Second}).DialContext,
			},
		},
	}
}

// Upload uploads a file to Uploadg and returns the public share URL.
func (u *UploadgUploader) Upload(filePath string) (string, error) {
	return u.UploadWithProgress(filePath, nil)
}

// UploadWithProgress uploads a file to Uploadg and reports progress.
//
// Two-step flow (verified live):
//  1. POST /uploads (multipart "file") → FileEntry with the server-computed
//     sha256 — compared against the local file so a truncated transfer never
//     becomes a trusted master.
//  2. POST /file-entries/{id}/shareable-link → public link with
//     expires_at=null. Return https://uploadg.com/drive/s/<hash>.
func (u *UploadgUploader) UploadWithProgress(filePath string, progress ProgressFunc) (string, error) {
	return u.uploadWithWait(filePath, progress, hostSemAcquireTimeout)
}

// archiveUploadgWait is how long a master move into the permanent archive waits
// for one of Uploadg's two fleet-wide upload slots. The processor promotes the
// only master copy of a recording here; skipping it (the 2-minute default) left
// the recording with no master at all, so waiting is always the better trade.
const archiveUploadgWait = 15 * time.Minute

// uploadgBufferCooldown is how long the fleet pauses Uploadg master uploads
// after the account's 10 GB pending-resumable-upload buffer is exhausted
// (HTTP 422/423). Clearing stale TUS sessions or letting in-flight uploads
// finish drains the buffer; hammering it with retries makes the 422 persist.
const uploadgBufferCooldown = 30 * time.Minute

// Uploadg's free tier reserves 10 GB of pending resumable (TUS) upload bytes
// per account. Keep our own process below that ceiling so a burst of multi-GB
// archive moves cannot self-inflict HTTP 422 on the whole fleet.
const defaultUploadgInflightMB = 8192

var (
	uploadgInflightMu    sync.Mutex
	uploadgInflightBytes int64
)

func uploadgMaxInflightBytes() int64 {
	mb := envIntDefault("UPLOADG_MAX_INFLIGHT_MB", defaultUploadgInflightMB)
	if mb <= 0 {
		return 0 // 0 disables the byte cap
	}
	return int64(mb) << 20
}

// acquireUploadgInflight reserves size bytes of the process-wide pending
// resumable budget, waiting up to wait for other uploads to drain. Oversized
// single files are allowed when nothing else is in flight (otherwise they
// could never be archived), so the cap never becomes a permanent skip.
func acquireUploadgInflight(size int64, wait time.Duration) (func(), bool) {
	capBytes := uploadgMaxInflightBytes()
	if capBytes <= 0 || size <= 0 {
		return func() {}, true
	}
	if size > capBytes {
		capBytes = size
	}
	deadline := time.Now().Add(wait)
	for {
		uploadgInflightMu.Lock()
		if uploadgInflightBytes+size <= capBytes {
			uploadgInflightBytes += size
			uploadgInflightMu.Unlock()
			var once sync.Once
			return func() {
				once.Do(func() {
					uploadgInflightMu.Lock()
					uploadgInflightBytes -= size
					if uploadgInflightBytes < 0 {
						uploadgInflightBytes = 0
					}
					uploadgInflightMu.Unlock()
				})
			}, true
		}
		uploadgInflightMu.Unlock()
		if time.Now().After(deadline) {
			return nil, false
		}
		time.Sleep(5 * time.Second)
	}
}

func backoffUploadgOnBufferExhaustion(reason error) {
	msg := ""
	if reason != nil {
		msg = ": " + firstLine(reason.Error())
	}
	disableHostFor("Uploadg", uploadgBufferCooldown, "pending resumable upload buffer exhausted (HTTP 422/423)"+msg)
}

// UploadForArchive uploads a file to Uploadg that MUST land: it waits up to
// archiveUploadgWait for an upload slot instead of reporting the host busy.
func (u *UploadgUploader) UploadForArchive(filePath string, progress ProgressFunc) (string, error) {
	return u.uploadWithWait(filePath, progress, archiveUploadgWait)
}

func (u *UploadgUploader) uploadWithWait(filePath string, progress ProgressFunc, wait time.Duration) (string, error) {
	if isFleetHostBackedOff("Uploadg") || isHostTimedOut("Uploadg") {
		return "", fmt.Errorf("uploadg: host backed off (pending resumable buffer exhausted or daily limit), auto re-enables at %s",
			fleetHostBackoffUntil("Uploadg").Format(time.RFC3339))
	}
	start := time.Now()
	release, ok := acquireHostSemWithin("Uploadg", wait)
	if !ok {
		return "", fmt.Errorf("uploadg: upload slot busy - host saturated, skipped this attempt (deadline exceeded)")
	}
	defer release()

	fi, serr := os.Stat(filePath)
	if serr != nil {
		return "", fmt.Errorf("stat file: %w", serr)
	}
	remaining := wait - time.Since(start)
	if remaining < 5*time.Second {
		remaining = 5 * time.Second
	}
	releaseInflight, ok := acquireUploadgInflight(fi.Size(), remaining)
	if !ok {
		return "", fmt.Errorf("uploadg: pending resumable upload byte budget full - skipped this attempt (deferred to backfill)")
	}
	defer releaseInflight()

	tokens := append([]string{}, u.tokens...)
	if len(tokens) == 0 {
		return "", fmt.Errorf("Uploadg token not configured")
	}

	// Quota ledger path: reserve one account atomically across the fleet,
	// pinning that token for the entire upload. Failure releases the slot and
	// excludes that account for the rest of this attempt so auth/contention
	// rotates to another account instead of hammering one.
	if !masterQuotaDisabled() && server.GetDBClient() != nil {
		excluded := map[string]bool{}
		attempts := len(tokens) + 1
		if attempts < 3 {
			attempts = 3
		}
		var lastErr error
		for attempt := 1; attempt <= attempts; attempt++ {
			if attempt > 1 {
				time.Sleep(uploadBackoff(attempt-2, lastErr))
			}
			candidates := tokensExcluding(MasterQuotaProviderUploadg, tokens, excluded)
			if len(candidates) == 0 {
				if lastErr != nil {
					if isUploadgAccountContentionError(lastErr) {
						backoffUploadgOnBufferExhaustion(lastErr)
					}
					return "", lastErr
				}
				break
			}
			lease, rerr := reserveMasterUploadAtomically(MasterQuotaProviderUploadg, candidates, uploadgQuotaPolicy(), filePath)
			if rerr != nil {
				return "", rerr
			}
			if lease == nil {
				// Ledger became unavailable after the pre-check: fall back to
				// the legacy process-local rotation below.
				break
			}
			link, err := u.uploadOnce(filePath, lease.Token, progress)
			if err == nil {
				if cerr := lease.commit(link); cerr != nil {
					fmt.Printf("warn: uploadg quota commit failed for %s: %v\n", lease.Filename, cerr)
				}
				u.mu.Lock()
				u.lastAccountKey = lease.AccountKey
				u.token = lease.Token
				u.mu.Unlock()
				return link, nil
			}
			lease.release()
			lastErr = fmt.Errorf("upload file: %w", err)
			if isUploadRateLimited(err) {
				continue
			}
			if isUploadAuthError(err) || isUploadgAccountContentionError(err) {
				excluded[MasterAccountKey(MasterQuotaProviderUploadg, lease.Token)] = true
				continue
			}
		}
		if lastErr != nil {
			return "", lastErr
		}
	}

	// Legacy process-local rotation path (no Supabase / quota disabled).
	tok := u.rotateUploadToken()
	if tok == "" {
		return "", fmt.Errorf("Uploadg token not configured")
	}
	rejected := 1 // the starting token counts as tried
	attempts := 3
	if n := u.tokenCount() + 1; n > attempts {
		attempts = n
	}
	var lastErr error
	for attempt := 1; attempt <= attempts; attempt++ {
		if attempt > 1 {
			time.Sleep(uploadBackoff(attempt-2, lastErr))
		}
		link, err := u.uploadOnce(filePath, tok, progress)
		if err == nil {
			u.mu.Lock()
			u.lastAccountKey = MasterAccountKey(MasterQuotaProviderUploadg, tok)
			u.token = tok
			u.mu.Unlock()
			return link, nil
		}
		lastErr = fmt.Errorf("upload file: %w", err)
		if isUploadRateLimited(err) {
			time.Sleep(uploadBackoff(attempt, err))
			continue
		}
		if isUploadAuthError(err) {
			if rejected >= u.tokenCount() {
				return "", fmt.Errorf("uploadg: %w (all %d configured accounts rejected the credential)", lastErr, rejected)
			}
			next, ok := u.nextToken(tok)
			if !ok {
				return "", lastErr
			}
			rejected++
			tok = next
			continue
		}
		if isUploadgAccountContentionError(err) {
			if rejected >= u.tokenCount() || u.tokenCount() < 2 {
				backoffUploadgOnBufferExhaustion(lastErr)
				return "", fmt.Errorf("uploadg: %w (all %d configured accounts busy)", lastErr, rejected)
			}
			next, ok := u.nextToken(tok)
			if !ok {
				backoffUploadgOnBufferExhaustion(lastErr)
				return "", lastErr
			}
			rejected++
			tok = next
			continue
		}
	}
	return "", lastErr
}

func (u *UploadgUploader) authedJSON(method, path, body, token string) (*http.Response, error) {
	req, err := http.NewRequest(method, uploadgAPIBase+path, strings.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", defaultUserAgent)
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Accept", "application/json")
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	return u.client.Do(req)
}

func (u *UploadgUploader) uploadOnce(filePath, token string, progress ProgressFunc) (string, error) {
	fi, err := os.Stat(filePath)
	if err != nil {
		return "", fmt.Errorf("stat file: %w", err)
	}
	if fi.Size() > uploadgDirectLimit {
		return u.uploadTUS(filePath, fi.Size(), token, progress)
	}

	// Step 1: upload (small files only — see uploadgDirectLimit).
	body, contentLen, contentType, file, err := multipartStreamWithProgress(
		nil, "file", filePath, "Uploadg", progress,
	)
	if err != nil {
		return "", fmt.Errorf("multipart stream: %w", err)
	}
	defer file.Close()

	req, err := http.NewRequest("POST", uploadgAPIBase+"/uploads", body)
	if err != nil {
		return "", fmt.Errorf("create request: %w", err)
	}
	req.Header.Set("User-Agent", defaultUserAgent)
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Content-Type", contentType)
	req.ContentLength = contentLen

	resp, err := u.client.Do(req)
	if err != nil {
		return "", fmt.Errorf("do request: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusTooManyRequests {
		return "", fmt.Errorf("uploadg: rate limited (HTTP 429)")
	}
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return "", fmt.Errorf("uploadg: credentials rejected (HTTP %d)", resp.StatusCode)
	}
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusCreated {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 8192))
		return "", fmt.Errorf("upload failed with status %d: %s", resp.StatusCode, string(b))
	}

	var up struct {
		FileEntry struct {
			ID       int64  `json:"id"`
			Checksum string `json:"checksum"`
		} `json:"fileEntry"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&up); err != nil {
		return "", fmt.Errorf("decode upload response: %w", err)
	}
	if up.FileEntry.ID == 0 {
		return "", fmt.Errorf("upload response missing file entry id")
	}

	// Integrity gate: the server hashed what it received. A mismatch means
	// the transfer truncated — retrying is correct, trusting it is not.
	if local := fileSHA256(filePath); local != "" && up.FileEntry.Checksum != "" &&
		!strings.EqualFold(local, up.FileEntry.Checksum) {
		return "", fmt.Errorf("uploadg: checksum mismatch (local %s vs server %s)", local[:16], up.FileEntry.Checksum[:16])
	}

	return u.finishUpload(up.FileEntry.ID, token)
}

// finishUpload creates the public shareable link for an uploaded file entry
// (the direct and TUS paths share this step).
func (u *UploadgUploader) finishUpload(entryID int64, token string) (string, error) {
	// Step 2: public shareable link (expires_at=null on free accounts).
	lr, err := u.authedJSON("POST", fmt.Sprintf("/file-entries/%d/shareable-link", entryID), "{}", token)
	if err != nil {
		return "", fmt.Errorf("create shareable link: %w", err)
	}
	defer lr.Body.Close()
	if lr.StatusCode == http.StatusUnauthorized || lr.StatusCode == http.StatusForbidden {
		// Same classifier as the upload POST so the caller rotates accounts.
		return "", fmt.Errorf("uploadg: credentials rejected (HTTP %d) on shareable link", lr.StatusCode)
	}
	if lr.StatusCode != http.StatusOK && lr.StatusCode != http.StatusCreated {
		b, _ := io.ReadAll(io.LimitReader(lr.Body, 8192))
		return "", fmt.Errorf("shareable link failed with status %d: %s", lr.StatusCode, string(b))
	}
	var sl struct {
		Link struct {
			Hash      string  `json:"hash"`
			ExpiresAt *string `json:"expires_at"`
		} `json:"link"`
	}
	if err := json.NewDecoder(lr.Body).Decode(&sl); err != nil {
		return "", fmt.Errorf("decode shareable link: %w", err)
	}
	if sl.Link.Hash == "" {
		return "", fmt.Errorf("shareable link response missing hash")
	}
	if sl.Link.ExpiresAt != nil && *sl.Link.ExpiresAt != "" {
		// The whole point of this host is permanence — surface any policy
		// change loudly instead of silently archiving to expiring links.
		return "", fmt.Errorf("uploadg: shareable link unexpectedly expires at %s (policy change?)", *sl.Link.ExpiresAt)
	}
	return "https://uploadg.com/drive/s/" + sl.Link.Hash, nil
}

// parseUploadgTokenList splits a comma-separated token list (also tolerates a
// single token or an empty string).
func parseUploadgTokenList(raw string) []string {
	var out []string
	for _, t := range strings.Split(raw, ",") {
		if t = strings.TrimSpace(t); t != "" {
			out = append(out, t)
		}
	}
	return out
}
