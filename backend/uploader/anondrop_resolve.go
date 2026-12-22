package uploader

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
)

// AnonDrop page links embed a direct, Range-capable file URL:
//
//	https://anondrop.net/<id>  ->  https://anondrop.net/<id>/<filename>?download=true
//
// ResolveAnonDropDirectURL accepts either a page link or an already-direct
// link and returns the direct URL plus the page URL to use as Referer.
// Shared by the post-upload verifier and the processor's downloader so both
// resolve links identically.
var (
	anonDropDirectURLRe  = regexp.MustCompile(`https?://[^"'\\\s<>]+?\?download=true`)
	anonDropDirectPathRe = regexp.MustCompile(`["'](/[A-Za-z0-9]+/[^"'\s<>]+?\?download=true)["']`)
)

func ResolveAnonDropDirectURL(ctx context.Context, client *http.Client, link string) (direct, referer string, err error) {
	link = strings.TrimSpace(link)
	if link == "" {
		return "", "", fmt.Errorf("anondrop link is empty")
	}
	if strings.Contains(link, "download=true") {
		referer = link
		if u, perr := url.Parse(link); perr == nil && strings.Contains(u.Path, "/") {
			parts := strings.Split(strings.Trim(u.Path, "/"), "/")
			if len(parts) > 1 {
				referer = u.Scheme + "://" + u.Host + "/" + parts[0]
			}
		}
		return link, referer, nil
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, link, nil)
	if err != nil {
		return "", "", fmt.Errorf("anondrop page: %w", err)
	}
	req.Header.Set("User-Agent", defaultUserAgent)
	req.Header.Set("Accept", "text/html,application/xhtml+xml")
	resp, err := client.Do(req)
	if err != nil {
		return "", "", fmt.Errorf("anondrop page: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusGone {
		return "", "", fmt.Errorf("anondrop page HTTP %d (link dead)", resp.StatusCode)
	}
	if resp.StatusCode != http.StatusOK {
		return "", "", fmt.Errorf("anondrop page HTTP %d", resp.StatusCode)
	}
	html, err := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if err != nil {
		return "", "", fmt.Errorf("anondrop page body: %w", err)
	}
	if m := anonDropDirectURLRe.FindString(string(html)); m != "" {
		return m, link, nil
	}
	if m := anonDropDirectPathRe.FindStringSubmatch(string(html)); len(m) >= 2 {
		base, perr := url.Parse(link)
		if perr != nil {
			return "", "", fmt.Errorf("anondrop page: %w", perr)
		}
		ref, perr := url.Parse(m[1])
		if perr != nil {
			return "", "", fmt.Errorf("anondrop page direct link: %w", perr)
		}
		return base.ResolveReference(ref).String(), link, nil
	}
	return "", "", fmt.Errorf("anondrop page has no download link")
}
