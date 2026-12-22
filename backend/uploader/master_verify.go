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

// verifyMasterUploadLink performs a cheap Range(0-0) probe against a freshly
// uploaded free-host master link before it is journaled as a success. A host
// that returns a page/HTML/error/wrong-length instead of the uploaded bytes is
// treated as a failed upload, so the archive waterfall moves on and the
// processing node never gets a dead master link.
func verifyMasterUploadLink(host, link string, expectedSize int64) error {
	if !isProbationHost(host) {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	client := &http.Client{
		Timeout: 30 * time.Second,
		Transport: &http.Transport{
			DialContext:         (&net.Dialer{Timeout: 15 * time.Second}).DialContext,
			MaxIdleConns:        4,
			IdleConnTimeout:     30 * time.Second,
			TLSHandshakeTimeout: 15 * time.Second,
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
