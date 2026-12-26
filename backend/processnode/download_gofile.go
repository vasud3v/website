package processnode

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/teacat/chaturbate-dvr/uploader"
)

var (
	goFileLastGoodMu  sync.Mutex
	goFileLastGoodTok string
)

// downloadGoFileMaster pulls a master from the GoFile transfer tier.
//
// The recording node archives there while Uploadg's daily DOWNLOAD quota is
// exhausted, and it journals the RESOLVED direct link
// (https://store-*.gofile.io/download/web/<id>/<name>) so the processor does not
// have to call the /contents listing API at all — that call is guest rate
// limited and needs the generated X-Website-Token.
//
// Verified live 2026-12-19 from a fleet runner: the direct link answers
// 206 + Content-Range to a Range request, so the resume contract in
// DownloadMaster works unchanged. The accountToken cookie is attached when the
// fleet-wide guest account token is published (server.LoadGoFileAccount); the
// link itself is public, but GoFile prefers the cookie.
func downloadGoFileMaster(ctx context.Context, shareURL, dest string, logf func(string, ...any)) error {
	if !strings.HasPrefix(shareURL, "http://") && !strings.HasPrefix(shareURL, "https://") {
		return fmt.Errorf("unrecognized gofile link: %s", shareURL)
	}

	written := int64(0)
	if st, err := os.Stat(dest); err == nil && st.Size() > 0 {
		written = st.Size()
	}

	// The CDN link is account-scoped: GoFile answers the HTML landing page
	// unless the request carries the token of the account that uploaded the
	// file. Try all configured accounts (env tokens first, then the legacy
	// shared guest token) until one owns the file.
	tokens := orderedGoFileDownloadTokens()
	tokenIdx := 0
	contentID := goFileContentID(shareURL)
	currentURL := shareURL
	refreshed := false

	client := &http.Client{
		Timeout: 0, // masters are multi-GB; the job context carries the deadline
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

	maxAttempts := 5 + len(tokens)
	var lastErr error
	rotated := false
	for attempt := 0; attempt < maxAttempts; attempt++ {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if attempt > 0 && !rotated {
			backoff := attempt
			if backoff > 4 {
				backoff = 4
			}
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(time.Duration(1<<uint(backoff-1)) * time.Second):
			}
		}
		rotated = false
		acct := tokens[tokenIdx]

		rotateAccount := func(reason string) bool {
			if tokenIdx+1 >= len(tokens) {
				return false
			}
			tokenIdx++
			rotated = true
			if logf != nil {
				logf("processing: gofile account #%d cannot read the link (%s) — trying account #%d of %d", tokenIdx, reason, tokenIdx+1, len(tokens))
			}
			return true
		}

		req, err := http.NewRequestWithContext(ctx, http.MethodGet, currentURL, nil)
		if err != nil {
			return err
		}
		req.Header.Set("User-Agent", browserUA)
		req.Header.Set("Accept", "*/*")
		if acct != "" {
			req.Header.Set("Cookie", strings.Join([]string{"account" + "Token", acct}, "="))
			req.Header.Set("Authorization", "Bearer "+acct)
		}
		if written > 0 {
			req.Header.Set("Range", fmt.Sprintf("bytes=%d-", written))
		}

		resp, err := client.Do(req)
		if err != nil {
			lastErr = fmt.Errorf("gofile download: %w", err)
			continue
		}

		if resp.StatusCode == http.StatusRequestedRangeNotSatisfiable && written > 0 {
			if cr := resp.Header.Get("Content-Range"); cr != "" {
				if _, total, ok := parseContentRangeTotal(cr); ok && total == written {
					resp.Body.Close()
					markGoFileLastGood(acct)
					return nil
				}
			}
			resp.Body.Close()
			logf("processing: gofile range not satisfiable at %d bytes — restarting the download", written)
			if err := os.Remove(dest); err != nil && !os.IsNotExist(err) {
				return fmt.Errorf("gofile: reset partial download: %w", err)
			}
			written = 0
			lastErr = fmt.Errorf("gofile: range rejected, restarted")
			continue
		}
		if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusPartialContent {
			body, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
			resp.Body.Close()
			msg := strings.TrimSpace(string(body))
			if resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusGone {
				if fresh, ok := refreshGoFileLink(currentURL, contentID, acct, refreshed, logf); ok {
					currentURL, refreshed = fresh, true
					if err := os.Remove(dest); err != nil && !os.IsNotExist(err) {
						return fmt.Errorf("gofile: reset partial download: %w", err)
					}
					written = 0
					lastErr = fmt.Errorf("gofile download HTTP %d (link dead, refreshed): %s", resp.StatusCode, msg)
					continue
				}
				return fmt.Errorf("gofile download HTTP %d (link dead): %s", resp.StatusCode, msg)
			}
			if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
				if fresh, ok := refreshGoFileLink(currentURL, contentID, acct, refreshed, logf); ok {
					currentURL, refreshed = fresh, true
					lastErr = fmt.Errorf("gofile download HTTP %d (refreshed link): %s", resp.StatusCode, msg)
					continue
				}
				if rotateAccount(fmt.Sprintf("HTTP %d", resp.StatusCode)) {
					lastErr = fmt.Errorf("gofile download HTTP %d: %s", resp.StatusCode, msg)
					continue
				}
				return fmt.Errorf("gofile download HTTP %d: %s", resp.StatusCode, msg)
			}
			if resp.StatusCode == http.StatusTooManyRequests ||
				resp.StatusCode == http.StatusBadGateway ||
				resp.StatusCode == http.StatusServiceUnavailable ||
				resp.StatusCode == http.StatusGatewayTimeout ||
				resp.StatusCode == 530 {
				// GoFile returns 503 "Server is currently overloaded. Premium
				// accounts have priority access" under load; treat it as
				// transient and rotate accounts when available instead of
				// failing the whole job on the first hit.
				rotateAccount(fmt.Sprintf("HTTP %d", resp.StatusCode))
				lastErr = fmt.Errorf("gofile download HTTP %d: %s", resp.StatusCode, msg)
				continue
			}
			return fmt.Errorf("gofile download HTTP %d: %s", resp.StatusCode, msg)
		}

		// GoFile returns HTTP 200 with its ~3.4 KB SPA HTML page when a direct
		// link has expired or lacks a valid accountToken cookie. Reject it
		// before writing anything to disk so callers don't report a misleading
		// hash mismatch on HTML bytes.
		if ct := strings.ToLower(strings.TrimSpace(resp.Header.Get("Content-Type"))); strings.HasPrefix(ct, "text/html") {
			resp.Body.Close()
			if fresh, ok := refreshGoFileLink(currentURL, contentID, acct, refreshed, logf); ok {
				currentURL, refreshed = fresh, true
				if err := os.Remove(dest); err != nil && !os.IsNotExist(err) {
					return fmt.Errorf("gofile: reset partial download: %w", err)
				}
				written = 0
				lastErr = fmt.Errorf("gofile returned the HTML landing page — retrying with the freshly resolved link")
				continue
			}
			if rotateAccount("HTML landing page") {
				lastErr = fmt.Errorf("gofile returned the HTML landing page with account #%d", tokenIdx)
				continue
			}
			if acct == "" {
				return fmt.Errorf("gofile download returned HTML instead of video (link is account-scoped and no fleet GoFile account token is published)")
			}
			return fmt.Errorf("gofile download returned HTML instead of video (link dead or account token does not own the file)")
		}

		total := int64(-1)
		if resp.StatusCode == http.StatusPartialContent {
			if start, tot, ok := parseContentRangeTotal(resp.Header.Get("Content-Range")); ok {
				if start != written {
					resp.Body.Close()
					lastErr = fmt.Errorf("gofile range mismatch: server started at %d, wrote %d", start, written)
					continue
				}
				total = tot
			}
		} else if written > 0 {
			logf("processing: gofile ignored Range at %d bytes — restarting the download", written)
			written = 0
		}
		if total < 0 && resp.ContentLength > 0 {
			total = written + resp.ContentLength
		}

		f, err := openForAppend(dest, written)
		if err != nil {
			resp.Body.Close()
			return err
		}
		n, cerr := io.Copy(f, resp.Body)
		resp.Body.Close()
		if cerr == nil {
			if cerr = f.Sync(); cerr != nil {
				cerr = fmt.Errorf("gofile: sync: %w", cerr)
			}
		}
		if lerr := f.Close(); lerr != nil && cerr == nil {
			cerr = fmt.Errorf("gofile: close: %w", lerr)
		}
		written += n
		if cerr != nil {
			lastErr = fmt.Errorf("gofile download body: %w", cerr)
			continue
		}
		if total >= 0 && written < total {
			lastErr = fmt.Errorf("gofile download truncated: %d of %d bytes", written, total)
			continue
		}
		markGoFileLastGood(acct)
		return nil
	}
	if lastErr == nil {
		lastErr = fmt.Errorf("gofile download failed")
	}
	return lastErr
}

// refreshGoFileLink re-resolves the direct store link for a GoFile content id
// through the contents API with the owning account token. It returns the fresh
// URL only when it differs from the current one and we have not tried already.
func refreshGoFileLink(currentURL, contentID, acct string, alreadyRefreshed bool, logf func(string, ...any)) (string, bool) {
	if alreadyRefreshed || acct == "" || contentID == "" {
		return "", false
	}
	fresh, err := uploader.NewGoFileMasterUploader().ResolveFileLink(contentID, acct)
	if err != nil {
		if logf != nil {
			logf("processing: gofile link refresh failed for %s: %v", contentID, err)
		}
		return "", false
	}
	if strings.TrimSpace(fresh) == "" || fresh == currentURL {
		return "", false
	}
	if logf != nil {
		logf("processing: gofile direct link expired — refreshed %s via the contents API", contentID)
	}
	return fresh, true
}

// orderedGoFileDownloadTokens returns the configured GoFile accounts with the
// last account that successfully served a master first (sticky order, like the
// Uploadg downloader). If nothing is configured it returns one empty token so
// the request still runs and surfaces the missing-token error.
func orderedGoFileDownloadTokens() []string {
	toks := uploader.GoFileDownloadTokens()
	if len(toks) == 0 {
		return []string{""}
	}
	goFileLastGoodMu.Lock()
	last := goFileLastGoodTok
	goFileLastGoodMu.Unlock()
	if last == "" {
		return toks
	}
	out := make([]string, 0, len(toks))
	for _, t := range toks {
		if t == last {
			out = append(out, t)
		}
	}
	if len(out) == 0 {
		return toks
	}
	for _, t := range toks {
		if t != last {
			out = append(out, t)
		}
	}
	return out
}

func markGoFileLastGood(token string) {
	if strings.TrimSpace(token) == "" {
		return
	}
	goFileLastGoodMu.Lock()
	goFileLastGoodTok = token
	goFileLastGoodMu.Unlock()
}
