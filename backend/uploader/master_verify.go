package uploader

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// Verification of a multi-GB free-host upload goes through the host's page
// resolver and a proxy in front of the storage backend. Right after a large
// upload the first page load or range probe can take far longer than 30s
// (observed live on a 2.2 GB AnonDrop master: "probe request: context deadline
// exceeded"). A single short timeout treated a GOOD upload as failed, fed the
// host's probation streak and forced a full re-upload; retry transient probe
// failures with a longer per-attempt budget instead.
var (
	masterVerifyAttempts = 3
	masterVerifyTimeout  = 60 * time.Second
	masterVerifyBackoff  = 3 * time.Second
)

// verifyMasterUploadLink performs a cheap Range(0-0) probe against a freshly
// uploaded free-host master link before it is journaled as a success. A host
// that returns a page/HTML/error/wrong-length instead of the uploaded bytes is
// treated as a failed upload, so the archive waterfall moves on and the
// processing node never gets a dead master link.
func verifyMasterUploadLink(host, link string, expectedSize int64) error {
	if !isProbationHost(host) {
		return nil
	}
	var err error
	for attempt := 1; attempt <= masterVerifyAttempts; attempt++ {
		if attempt > 1 {
			time.Sleep(masterVerifyBackoff * time.Duration(attempt-1))
		}
		err = verifyMasterUploadLinkOnce(host, link, expectedSize)
		if err == nil {
			return nil
		}
		if !isRetryableVerifyError(err) {
			return err
		}
	}
	return err
}

// verifyMasterUploadLinkOnce runs one verification attempt with its own
// timeout, so a slow first page/range load can succeed on the next try.
func verifyMasterUploadLinkOnce(host, link string, expectedSize int64) error {
	ctx, cancel := context.WithTimeout(context.Background(), masterVerifyTimeout)
	defer cancel()
	client := &http.Client{
		Timeout: masterVerifyTimeout,
		Transport: &http.Transport{
			DialContext:         (&net.Dialer{Timeout: 15 * time.Second}).DialContext,
			MaxIdleConns:        4,
			IdleConnTimeout:     30 * time.Second,
			TLSHandshakeTimeout: 15 * time.Second,
			ResponseHeaderTimeout: masterVerifyTimeout,
		},
	}
	switch host {
	case AnonDropHost:
		direct, _, err := ResolveAnonDropDirectURL(ctx, client, link)
		if err != nil {
			return err
		}
		return probeRangeLink(ctx, client, direct, expectedSize, nil)
	case YukisboxHost:
		return probeRangeLink(ctx, client, link, expectedSize, map[string]string{"Accept": "*/*"})
	default:
		return nil
	}
}

// isRetryableVerifyError reports whether a verification failure is worth
// retrying (timeouts, connection errors, 5xx/429 from the host or proxy).
// Definitive rejections — HTML instead of bytes, size mismatch, 404/410 — are
// not retried: the link really is unusable.
func isRetryableVerifyError(err error) bool {
	if err == nil {
		return false
	}
	msg := strings.ToLower(err.Error())
	if strings.Contains(msg, "html instead") ||
		strings.Contains(msg, "size mismatch") ||
		strings.Contains(msg, "http 404") ||
		strings.Contains(msg, "http 410") ||
		strings.Contains(msg, "has no download link") {
		return false
	}
	return true
}

// probeRangeLink sends GET with Range: bytes=0-0 and verifies that the server
// reports the expected file size. It never downloads the body.
func probeRangeLink(ctx context.Context, client *http.Client, rawURL string, expectedSize int64, headers map[string]string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return fmt.Errorf("probe: %w", err)
	}
	req.Header.Set("User-Agent", defaultUserAgent)
	req.Header.Set("Range", "bytes=0-0")
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("probe request: %w", err)
	}
	defer resp.Body.Close()

	switch resp.StatusCode {
	case http.StatusPartialContent:
		total, ok := parseProbeContentRangeTotal(resp.Header.Get("Content-Range"))
		if !ok {
			return fmt.Errorf("probe: HTTP 206 without a usable Content-Range total")
		}
		if expectedSize > 0 && total != expectedSize {
			return fmt.Errorf("probe: size mismatch (server reports %d bytes, expected %d)", total, expectedSize)
		}
		return nil
	case http.StatusOK:
		ct := strings.ToLower(resp.Header.Get("Content-Type"))
		if strings.Contains(ct, "text/html") || strings.Contains(ct, "application/xhtml") {
			return fmt.Errorf("probe: server returned HTML instead of the uploaded file")
		}
		size := resp.ContentLength
		if size < 0 {
			if raw := strings.TrimSpace(resp.Header.Get("Content-Length")); raw != "" {
				if n, perr := strconv.ParseInt(raw, 10, 64); perr == nil {
					size = n
				}
			}
		}
		if expectedSize > 0 {
			if size < 0 {
				return fmt.Errorf("probe: HTTP 200 without Content-Length — cannot verify size")
			}
			if size != expectedSize {
				return fmt.Errorf("probe: size mismatch (server reports %d bytes, expected %d)", size, expectedSize)
			}
		}
		return nil
	default:
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return fmt.Errorf("probe: HTTP %d: %s", resp.StatusCode, snippet(b))
	}
}

// parseProbeContentRangeTotal parses "bytes 0-0/1234" -> 1234.
func parseProbeContentRangeTotal(cr string) (int64, bool) {
	cr = strings.TrimSpace(cr)
	if strings.HasPrefix(strings.ToLower(cr), "bytes ") {
		cr = strings.TrimSpace(cr[6:])
	}
	slash := strings.Index(cr, "/")
	if slash < 0 {
		return 0, false
	}
	tot := strings.TrimSpace(cr[slash+1:])
	if tot == "" || tot == "*" {
		return 0, false
	}
	n, err := strconv.ParseInt(tot, 10, 64)
	if err != nil || n < 0 {
		return 0, false
	}
	return n, true
}
