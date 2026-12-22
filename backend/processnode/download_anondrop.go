package processnode

import (
	"context"
	"fmt"
	"net/http"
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
// the page never leaves the stored journal link stale. Direct links are
// accepted as-is too.
//
// AnonDrop serves byte-exact files with Accept-Ranges: bytes (verified live:
// 206 + Content-Range), so the existing resumableStream resume contract works.

// downloadAnonDrop downloads the file into dest (which may already contain a
// partial download from an earlier attempt) with Range/resume.
func downloadAnonDrop(ctx context.Context, shareURL, dest string, logf func(string, ...any)) error {
	if !strings.HasPrefix(shareURL, "http://") && !strings.HasPrefix(shareURL, "https://") {
		return fmt.Errorf("unrecognized anondrop link: %s", shareURL)
	}

	client := &http.Client{
		Timeout: 0,
		Transport: &http.Transport{
			DialContext:         uploader.DohDialContext,
			MaxIdleConns:        16,
			MaxIdleConnsPerHost: 8,
			IdleConnTimeout:     90 * time.Second,
			TLSHandshakeTimeout: 20 * time.Second,
		},
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 5 {
				return fmt.Errorf("too many redirects")
			}
			return nil
		},
	}

	pageCtx, pageCancel := context.WithTimeout(ctx, 60*time.Second)
	direct, referer, err := uploader.ResolveAnonDropDirectURL(pageCtx, client, shareURL)
	pageCancel()
	if err != nil {
		return err
	}

	headers := map[string]string{
		"User-Agent": browserUA,
		"Accept":     "*/*",
	}
	if referer != "" {
		headers["Referer"] = referer
	}

	var lastErr error
	const maxAttempts = 5
	for attempt := 0; attempt < maxAttempts; attempt++ {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if attempt > 0 {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(time.Duration(1<<uint(attempt)) * time.Second):
			}
		}
		err := resumableStream(ctx, client, direct, dest, headers, logf, "AnonDrop")
		if err == nil {
			return nil
		}
		lastErr = fmt.Errorf("anondrop download: %w", err)
		if isPermanentDownloadError(err) {
			return lastErr
		}
		logf("processing: anondrop download attempt %d failed: %v", attempt+1, err)
	}
	if lastErr == nil {
		lastErr = fmt.Errorf("anondrop download failed")
	}
	return lastErr
}
