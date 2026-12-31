package processnode

import (
	"context"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/teacat/chaturbate-dvr/database"
)

var highlightMirrorPriority = []string{"MewPocket", "Catbox", "AnonDrop", "FileDitch"}

// isPermanentDeadStatus returns true only for definitive gone responses so
// transient 429/5xx/network hiccups never prune a healthy mirror.
func isPermanentDeadStatus(code int) bool {
	return code == http.StatusNotFound || code == http.StatusGone
}

// isUnplayableMirrorURL reports URLs that are page links rather than direct
// playable media. Buzzheavier's uploader returns a HTML landing page that
// answers 403 to HEAD/Range probes (observed 0/338 playable live), so those
// URLs must never be stored as clip mirrors or used as clip sources.
func isUnplayableMirrorURL(rawURL string) bool {
	rawURL = strings.TrimSpace(rawURL)
	if rawURL == "" {
		return true
	}
	u, err := url.Parse(rawURL)
	if err != nil {
		return false
	}
	host := strings.ToLower(u.Hostname())
	return host == "buzzheavier.com" || strings.HasSuffix(host, ".buzzheavier.com") ||
		host == "buzzheavier.to" || strings.HasSuffix(host, ".buzzheavier.to")
}

// checkMirrorAlive probes a direct clip mirror URL using HEAD with a 1-byte
// Range GET fallback when a host rejects HEAD (405/403).
func checkMirrorAlive(ctx context.Context, client *http.Client, rawURL string) bool {
	rawURL = strings.TrimSpace(rawURL)
	if isUnplayableMirrorURL(rawURL) {
		return false
	}
	if client == nil {
		client = &http.Client{Timeout: 10 * time.Second}
	}

	probe := func(method string, addRange bool) (int, error) {
		req, err := http.NewRequestWithContext(ctx, method, rawURL, nil)
		if err != nil {
			return 0, err
		}
		req.Header.Set("User-Agent", "Mozilla/5.0")
		if addRange {
			req.Header.Set("Range", "bytes=0-0")
		}
		resp, err := client.Do(req)
		if err != nil {
			return 0, err
		}
		_ = resp.Body.Close()
		return resp.StatusCode, nil
	}

	code, err := probe(http.MethodHead, false)
	if err != nil {
		return true // transient network failure: keep mirror
	}
	if code == http.StatusMethodNotAllowed || code == http.StatusForbidden {
		if gcode, gerr := probe(http.MethodGet, true); gerr == nil {
			code = gcode
		}
	}
	return !isPermanentDeadStatus(code)
}

// pruneDeadHighlightMirrors removes permanently dead (404/410) or unplayable
// mirror URLs from h.ClipMirrors and promotes a surviving mirror to h.ClipURL
// if the primary died. Returns (changed, allDead).
func pruneDeadHighlightMirrors(ctx context.Context, client *http.Client, h *database.PerformerHighlight) (bool, bool) {
	if h == nil {
		return false, false
	}
	if len(h.ClipMirrors) == 0 && strings.TrimSpace(h.ClipURL) == "" {
		return false, true
	}

	changed := false
	surviving := make(map[string]string, len(h.ClipMirrors))
	for host, link := range h.ClipMirrors {
		if strings.TrimSpace(link) == "" {
			delete(h.ClipMirrors, host)
			changed = true
			continue
		}
		if checkMirrorAlive(ctx, client, link) {
			surviving[host] = link
		} else {
			changed = true
		}
	}
	h.ClipMirrors = surviving

	primaryAlive := strings.TrimSpace(h.ClipURL) != "" && checkMirrorAlive(ctx, client, h.ClipURL)
	if !primaryAlive {
		newPrimary := ""
		for _, host := range highlightMirrorPriority {
			if link := surviving[host]; link != "" {
				newPrimary = link
				break
			}
		}
		if newPrimary == "" {
			for _, link := range surviving {
				if link != "" {
					newPrimary = link
					break
				}
			}
		}
		if newPrimary != h.ClipURL {
			h.ClipURL = newPrimary
			changed = true
		}
		if newPrimary == "" {
			return changed, true
		}
	}
	return changed, false
}
