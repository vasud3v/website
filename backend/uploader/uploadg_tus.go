package uploader

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// uploadgDirectLimit is the largest file sent through the plain multipart
// POST /uploads. Cloudflare fronts uploadg.com and its free/pro plan rejects
// any proxied request body over 100 MB with "413 Payload Too Large" — observed
// live 2026-12-16 on every recording (all >= 587 MB failed with a Cloudflare
// 413 page). Above this limit the uploader uses Uploadg's TUS resumable
// endpoint (/api/v1/tus/upload, 32 MB PATCH chunks), which is what their own
// web uploader uses (found in uploadg.com's frontend bundle).
const uploadgDirectLimit = 90 << 20

// uploadgTUSChunkSize is the PATCH chunk size for TUS uploads; 32 MB keeps
// each request far below Cloudflare's 100 MB body cap while limiting the
// number of requests.
const uploadgTUSChunkSize = 32 << 20

// uploadgFinalizeRetryBase scales the retry backoff for POST /tus/entries on
// transient origin/proxy failures (Cloudflare 524, 502/503/504, 429). Tests
// override this to keep unit tests fast.
var uploadgFinalizeRetryBase = 15 * time.Second

func isRetryableFinalizeStatus(code int) bool {
	if code == http.StatusTooManyRequests || code == http.StatusConflict ||
		code == http.StatusInternalServerError ||
		code == http.StatusBadGateway || code == http.StatusServiceUnavailable ||
		code == http.StatusGatewayTimeout {
		return true
	}
	// Cloudflare origin/timeout errors (520..524, esp. 524 while finalizing a multi-GB file).
	return code >= 520 && code <= 524
}

func (u *UploadgUploader) tusFinalizeWithRetry(uploadKey, token string) (*http.Response, error) {
	body, _ := json.Marshal(map[string]string{"uploadKey": uploadKey})
	var lastErr error
	const maxAttempts = 6
	for attempt := 1; attempt <= maxAttempts; attempt++ {
		if attempt > 1 {
			// Linear/capped wait: 15s, 30s, 60s (gives origin ~2+ min extra to finish hashing).
			wait := uploadgFinalizeRetryBase * time.Duration(1<<uint(attempt-2))
			if wait > 90*time.Second {
				wait = 90 * time.Second
			}
			time.Sleep(wait)
		}
		er, err := u.authedJSON("POST", "/tus/entries", string(body), token)
		if err != nil {
			lastErr = fmt.Errorf("finalize tus upload: %w", err)
			continue
		}
		if er.StatusCode == http.StatusOK || er.StatusCode == http.StatusCreated {
			return er, nil
		}
		b, _ := io.ReadAll(io.LimitReader(er.Body, 8192))
		io.Copy(io.Discard, er.Body)
		er.Body.Close()
		lastErr = fmt.Errorf("finalize tus upload failed with status %d: %s", er.StatusCode, string(b))
		if !isRetryableFinalizeStatus(er.StatusCode) {
			return nil, lastErr
		}
	}
	return nil, lastErr
}

// tusMetadata encodes the Upload-Metadata header value (comma-separated
// "key base64(value)" pairs), matching uploadg.com's own web client.
func tusMetadata(fields map[string]string) string {
	parts := make([]string, 0, len(fields))
	for k, v := range fields {
		parts = append(parts, k+" "+base64.StdEncoding.EncodeToString([]byte(v)))
	}
	return strings.Join(parts, ",")
}

func uploadgRandomID() string {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return strconv.FormatInt(time.Now().UnixNano(), 16)
	}
	return hex.EncodeToString(b[:])
}

// uploadTUS uploads a large file through Uploadg's TUS resumable endpoint:
// POST /api/v1/tus/upload (create session) -> sequential PATCH chunks to the
// Location URL -> POST /api/v1/tus/entries {uploadKey} to materialize the
// file entry -> shareable link.
func (u *UploadgUploader) uploadTUS(filePath string, fileSize int64, token string, progress ProgressFunc) (string, error) {
	base := filepath.Base(filePath)
	ext := strings.TrimPrefix(filepath.Ext(base), ".")
	mimeType := mime.TypeByExtension("." + ext)
	if mimeType == "" {
		mimeType = "application/octet-stream"
	}
	meta := tusMetadata(map[string]string{
		"name":            "tus-" + uploadgRandomID(),
		"clientName":      base,
		"clientExtension": ext,
		"clientMime":      mimeType,
		"clientSize":      strconv.FormatInt(fileSize, 10),
	})

	createReq, err := http.NewRequest("POST", uploadgAPIBase+"/tus/upload", nil)
	if err != nil {
		return "", fmt.Errorf("create tus request: %w", err)
	}
	createReq.Header.Set("User-Agent", defaultUserAgent)
	createReq.Header.Set("Authorization", "Bearer "+token)
	createReq.Header.Set("Accept", "application/json")
	createReq.Header.Set("Tus-Resumable", "1.0.0")
	createReq.Header.Set("Upload-Length", strconv.FormatInt(fileSize, 10))
	createReq.Header.Set("Upload-Metadata", meta)
	createResp, err := tusCreateWithRetry(u, createReq)
	if err != nil {
		return "", err
	}
	defer createResp.Body.Close()
	loc := createResp.Header.Get("Location")
	if loc == "" {
		return "", fmt.Errorf("create tus upload: missing Location header")
	}
	if strings.HasPrefix(loc, "/") {
		loc = "https://uploadg.com" + loc
	}
	// Release the session on any failure below: an abandoned TUS session keeps
	// holding the account's pending resumable upload buffer (10 GB fleet-wide),
	// which filled up and rejected new uploads with HTTP 422.
	completed := false
	defer func() {
		if !completed {
			u.tusCancelUpload(loc, token)
		}
	}()

	f, err := os.Open(filePath)
	if err != nil {
		return "", fmt.Errorf("open file: %w", err)
	}
	defer f.Close()

	var offset int64
	buf := make([]byte, uploadgTUSChunkSize)
	for offset < fileSize {
		want := uploadgTUSChunkSize
		if remain := fileSize - offset; remain < int64(want) {
			want = int(remain)
		}
		n, rerr := f.ReadAt(buf[:want], offset)
		if n == 0 {
			if rerr == nil {
				rerr = io.ErrUnexpectedEOF
			}
			return "", fmt.Errorf("read chunk at %d: %w", offset, rerr)
		}
		if err := u.tusPatchChunk(loc, buf[:n], offset, token); err != nil {
			return "", err
		}
		offset += int64(n)
		if progress != nil {
			progress("Uploadg", offset, fileSize)
		}
	}

	// Materialize the Drive entry from the completed TUS session.
	// Retry transient 524/5xx/429 errors: on multi-GB files Uploadg's origin
	// can exceed Cloudflare's 100s timeout while hashing/moving the file, and
	// failing immediately would DELETE a completely uploaded session.
	uploadKey := loc[strings.LastIndex(loc, "/")+1:]
	er, err := u.tusFinalizeWithRetry(uploadKey, token)
	if err != nil {
		return "", err
	}
	defer er.Body.Close()
	var up struct {
		FileEntry struct {
			ID       int64  `json:"id"`
			Checksum string `json:"checksum"`
		} `json:"fileEntry"`
	}
	if err := json.NewDecoder(er.Body).Decode(&up); err != nil {
		return "", fmt.Errorf("decode tus finalize response: %w", err)
	}
	if up.FileEntry.ID == 0 {
		return "", fmt.Errorf("tus finalize response missing file entry id")
	}
	completed = true
	if local := fileSHA256(filePath); local != "" && up.FileEntry.Checksum != "" &&
		!strings.EqualFold(local, up.FileEntry.Checksum) {
		return "", fmt.Errorf("uploadg: checksum mismatch (local %s vs server %s)", local[:16], up.FileEntry.Checksum[:16])
	}
	return u.finishUpload(up.FileEntry.ID, token)
}

// tusCreateWithRetry creates the TUS upload session, retrying the two
// account-level contention errors Uploadg returns when several fleet nodes
// create sessions at once (observed 2026-12-17: 337 failed / 487 OK in 24 h):
//
//	422 "Pending resumable upload buffer limit (10 GB)" — the account's
//	   aggregate pending-tus buffer is full; it drains as in-flight uploads
//	   finish, so waiting is the only correct response.
//	423 "Another resumable upload is starting" — serialize overlapping creates.
//	429 — the documented rate limit (Retry-After honored by uploadBackoff).
//
// All three are transient: the previous behavior failed the host instantly,
// the master copy never landed, and the mass retry burst at session end made
// the contention WORSE (every node re-created sessions simultaneously).
// Backoff is deliberately long (5s → 2min cap, ~6 tries ≈ 5 min) because the
// buffer frees on the scale of other uploads finishing, not milliseconds.
func tusCreateWithRetry(u *UploadgUploader, createReq *http.Request) (*http.Response, error) {
	var lastErr error
	for attempt := 1; attempt <= 6; attempt++ {
		if attempt > 1 {
			time.Sleep(time.Duration(math.Min(float64(5*attempt*attempt), 120)) * time.Second)
		}
		resp, err := u.client.Do(createReq)
		if err != nil {
			lastErr = fmt.Errorf("create tus upload: %w", err)
			continue
		}
		if resp.StatusCode == http.StatusCreated {
			return resp, nil
		}
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 8192))
		io.Copy(io.Discard, resp.Body)
		resp.Body.Close()
		if resp.StatusCode == http.StatusTooManyRequests {
			lastErr = fmt.Errorf("uploadg: rate limited (HTTP 429)")
			continue
		}
		if resp.StatusCode == http.StatusUnprocessableEntity || resp.StatusCode == http.StatusLocked {
			lastErr = fmt.Errorf("create tus upload failed with status %d: %s", resp.StatusCode, string(b))
			// With multiple accounts configured, hand the 422/423 straight back
			// to uploadWithWait so it can rotate to an account whose pending
			// buffer is not saturated instead of sleeping ~5 min on this one.
			if u.tokenCount() > 1 {
				return nil, lastErr
			}
			// Single-account: buffer-full/contention won't clear within a few
			// seconds. Fail fast so promotion/repair doesn't block the pipeline;
			// the next backfill/retry attempt will try again after pressure drops.
			return nil, lastErr
		}
		return nil, fmt.Errorf("create tus upload failed with status %d: %s", resp.StatusCode, string(b))
	}
	if lastErr == nil {
		lastErr = fmt.Errorf("create tus upload failed")
	}
	return nil, lastErr
}

// tusPatchChunk sends one TUS PATCH and verifies the server advanced the
// offset, retrying transient failures.
func (u *UploadgUploader) tusPatchChunk(loc string, chunk []byte, offset int64, token string) error {
	var lastErr error
	for attempt := 1; attempt <= 4; attempt++ {
		if attempt > 1 {
			time.Sleep(uploadBackoff(attempt-2, lastErr))
			// A failed PATCH may still have reached the server. Ask for the
			// authoritative offset before resending: if the server already
			// has this whole chunk we are done.
			if cur, herr := u.tusHeadOffset(loc, token); herr == nil {
				if cur == offset+int64(len(chunk)) {
					return nil
				}
				if cur != offset {
					return fmt.Errorf("tus patch: server offset %d, expected %d", cur, offset)
				}
			}
		}
		req, err := http.NewRequest("PATCH", loc, bytes.NewReader(chunk))
		if err != nil {
			return fmt.Errorf("create tus patch: %w", err)
		}
		req.ContentLength = int64(len(chunk))
		req.Header.Set("User-Agent", defaultUserAgent)
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("Tus-Resumable", "1.0.0")
		req.Header.Set("Upload-Offset", strconv.FormatInt(offset, 10))
		req.Header.Set("Content-Type", "application/offset+octet-stream")
		resp, err := u.client.Do(req)
		if err != nil {
			lastErr = fmt.Errorf("tus patch at %d: %w", offset, err)
			continue
		}
		if resp.StatusCode == http.StatusNoContent || resp.StatusCode == http.StatusOK {
			io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
			resp.Body.Close()
			if got := resp.Header.Get("Upload-Offset"); got != "" {
				if next, perr := strconv.ParseInt(got, 10, 64); perr == nil && next != offset+int64(len(chunk)) {
					return fmt.Errorf("tus patch: server offset %d, expected %d", next, offset+int64(len(chunk)))
				}
			}
			return nil
		}
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		resp.Body.Close()
		if resp.StatusCode == http.StatusTooManyRequests {
			lastErr = fmt.Errorf("uploadg: rate limited (HTTP 429)")
			continue
		}
		lastErr = fmt.Errorf("tus patch failed with status %d: %s", resp.StatusCode, string(b))
		if resp.StatusCode >= 400 && resp.StatusCode < 500 {
			return lastErr // non-retryable client error
		}
	}
	if lastErr == nil {
		lastErr = fmt.Errorf("tus patch failed")
	}
	return lastErr
}

// tusCancelUpload DELETEs an unfinished TUS session so the server frees the
// pending resumable upload buffer it reserves. Best-effort: the upload already
// failed, so a delete error must not mask the original failure. Bounded with a
// short timeout so a hung DELETE cannot hold an Uploadg semaphore slot for the
// client's 120-minute transfer timeout.
func (u *UploadgUploader) tusCancelUpload(loc, token string) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "DELETE", loc, nil)
	if err != nil {
		return
	}
	req.Header.Set("User-Agent", defaultUserAgent)
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Tus-Resumable", "1.0.0")
	resp, err := u.client.Do(req)
	if err != nil {
		return
	}
	io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	resp.Body.Close()
}

// tusHeadOffset asks the TUS server for the current Upload-Offset.
func (u *UploadgUploader) tusHeadOffset(loc, token string) (int64, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "HEAD", loc, nil)
	if err != nil {
		return 0, err
	}
	req.Header.Set("User-Agent", defaultUserAgent)
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Tus-Resumable", "1.0.0")
	resp, err := u.client.Do(req)
	if err != nil {
		return 0, err
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return 0, fmt.Errorf("tus head: status %d", resp.StatusCode)
	}
	return strconv.ParseInt(resp.Header.Get("Upload-Offset"), 10, 64)
}
