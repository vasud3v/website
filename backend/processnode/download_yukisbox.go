package processnode

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/teacat/chaturbate-dvr/uploader"
)

// downloadYukisbox pulls a master from the Yukisbox archive tier.
//
// Yukisbox share URLs (https://yukiapi.site/file/<uid>) serve the uploaded
// file bytes directly with HTTP Range support (verified live: 206 +
// Content-Range on a Range request), so the existing resumableStream resume
// contract works unchanged.
func downloadYukisbox(ctx context.Context, shareURL, dest string, logf func(string, ...any)) error {
	if !strings.HasPrefix(shareURL, "http://") && !strings.HasPrefix(shareURL, "https://") {
		return fmt.Errorf("unrecognized yukisbox link: %s", shareURL)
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

	headers := map[string]string{
		"User-Agent": browserUA,
		"Accept":     "*/*",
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
		err := resumableStream(ctx, client, shareURL, dest, headers, logf, "Yukisbox")
		if err == nil {
			return nil
		}
		lastErr = fmt.Errorf("yukisbox download: %w", err)
		if isPermanentDownloadError(err) {
			return lastErr
		}
		logf("processing: yukisbox download attempt %d failed: %v", attempt+1, err)
	}
	if lastErr == nil {
		lastErr = fmt.Errorf("yukisbox download failed")
	}
	return lastErr
}
