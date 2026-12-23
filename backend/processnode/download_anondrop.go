package processnode

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/teacat/chaturbate-dvr/uploader"
)

// downloadAnonDrop pulls a master from the AnonDrop archive tier.
//
// Stored links are the public page (https://anondrop.net/<id>); the page embeds
// a direct Range-capable download URL of the form
// https://anondrop.net/<id>/<filename>?download=true. The direct URL is
// resolved on each attempt (a few KB page fetch) so a filename/URL change on
// the page never leaves the stored journal link stale, and so a transient page
// timeout does not fail the whole download. Direct links are accepted as-is too.
//
// AnonDrop serves byte-exact files with Accept-Ranges: bytes (verified live:
// 206 + Content-Range), so the existing resumableStream resume contract works.

// Tuning knobs for the download retry loop (vars so tests can shrink them).
var (
	// anonDropDownloadMaxNoProgress is how many consecutive attempts may fail
	// without advancing the downloaded byte count before giving up. Attempts
	// that make progress reset the counter, so a multi-GB transfer over a
	// flaky link can survive many mid-stream EOFs.
	anonDropDownloadMaxNoProgress = 5
	anonDropDownloadBackoff       = 2 * time.Second
	anonDropDownloadPageTimeout   = 60 * time.Second
)

func anonDropDestSize(dest string) int64 {
	if st, err := os.Stat(dest); err == nil && st.Size() > 0 {
		return st.Size()
	}
	return 0
}

// downloadAnonDrop downloads the file into dest (which may already contain a
// partial download from an earlier attempt) with Range/resume.
func downloadAnonDrop(ctx context.Context, shareURL, dest string, logf func(string, ...any)) error {
	if !strings.HasPrefix(shareURL, "http://") && !strings.HasPrefix(shareURL, "https://") {
		return fmt.Errorf("unrecognized anondrop link: %s", shareURL)
	}

	client := &http.Client{
		Timeout: 0,
		Transport: &http.Transport{
			DialContext:           uploader.DohDialContext,
			MaxIdleConns:          16,
			MaxIdleConnsPerHost:   8,
			IdleConnTimeout:       90 * time.Second,
			TLSHandshakeTimeout:   20 * time.Second,
			ResponseHeaderTimeout: 60 * time.Second,
		},
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 5 {
				return fmt.Errorf("too many redirects")
			}
			return nil
		},
	}

	lastSize := anonDropDestSize(dest)
	noProgress := 0
	var lastErr error

	for attempt := 1; ; attempt++ {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if attempt > 1 || noProgress > 0 {
			// Back off only when the previous attempt made no progress; a
			// mid-stream EOF after real bytes should resume immediately.
			delay := anonDropDownloadBackoff
			for i := 0; i < noProgress && delay < 30*time.Second; i++ {
				delay *= 2
			}
			if delay > 30*time.Second {
				delay = 30 * time.Second
			}
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(delay):
			}
		}

		// Re-resolve the page on every attempt: AnonDrop's direct URL can
		// change or the page load can time out transiently right after a
		// large upload.
		pageCtx, pageCancel := context.WithTimeout(ctx, anonDropDownloadPageTimeout)
		direct, referer, rerr := uploader.ResolveAnonDropDirectURL(pageCtx, client, shareURL)
		pageCancel()
		if rerr != nil {
			lastErr = rerr
			if isPermanentDownloadError(rerr) {
				return lastErr
			}
			noProgress++
			logf("processing: anondrop download attempt %d page resolve failed: %v", attempt, rerr)
			if noProgress >= anonDropDownloadMaxNoProgress {
				return lastErr
			}
			continue
		}

		headers := map[string]string{
			"User-Agent": browserUA,
			"Accept":     "*/*",
		}
		if referer != "" {
			headers["Referer"] = referer
		}

		err := resumableStream(ctx, client, direct, dest, headers, logf, "AnonDrop")
		if err == nil {
			return nil
		}
		lastErr = fmt.Errorf("anondrop download: %w", err)
		if isPermanentDownloadError(err) {
			return lastErr
		}

		cur := anonDropDestSize(dest)
		if cur > lastSize {
			// The attempt advanced the file before failing: keep resuming.
			noProgress = 0
			lastSize = cur
			logf("processing: anondrop download attempt %d interrupted at %d bytes: %v", attempt, cur, err)
		} else {
			noProgress++
			logf("processing: anondrop download attempt %d failed: %v", attempt, err)
		}
		if noProgress >= anonDropDownloadMaxNoProgress {
			return lastErr
		}
	}
}
