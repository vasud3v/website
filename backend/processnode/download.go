// Package processnode implements the dedicated processing node (node-6).
//
// Recording nodes archive finished recordings to the master hosts (Uploadg)
// and enqueue them on processing_queue. This node never
// records and is never assigned a channel: it claims queued jobs, downloads
// the master copy back from an archive host, processes the video with
// FFmpeg (faststart remux + thumbnail/sprite/preview generation) and uploads
// the processed video to every playback video host, saving links + metadata.
package processnode

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"

	"github.com/teacat/chaturbate-dvr/internal"
	"github.com/teacat/chaturbate-dvr/server"
	"github.com/teacat/chaturbate-dvr/uploader"
	"time"
)

const browserUA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

// downloadMasterURLs is the preference order for pulling a recording back
// from the master archives.
//
// MewPocket first: it is our own instance and the only tier with NO daily
// download quota and no anti-bot gate, so it is both the fastest and the only
// source that survives Uploadg's `pat_download_limit_exceeded` window (which
// starved the fleet for 17 h on 2026-12-18). Uploadg next — the permanent
// archive that holds every recording. Origrid is the legacy token page
// (/dl/<token>). Hxfile and FreeDL were dropped 2026-12-16: their free
// downloads are captcha-gated, so attempts only burn time; their copies remain
// for manual browser recovery via the journal.
var downloadMasterURLs = []string{"MewPocket", "GoFileMaster", "AnonDrop", "Yukisbox", "Origrid", "Uploadg"}

// downloadMasterOrder picks the host order for this job. Uploadg stays first
// while its api is healthy — it is the permanent archive and by far the fastest
// path (MewPocket measured ~1 MB/s on 2026-12-19, so a 2 GB master took ~35 min).
// While the Uploadg download-quota breaker is armed the order flips, because
// Uploadg would only answer 429.
func downloadMasterOrder(links map[string]string) []string {
	// While the Uploadg download-quota breaker is armed, try MewPocket first
	// and fall back to GoFileMaster if both masters cannot serve it.
	if _, armed := uploadgQuotaOutageActive(); armed {
		return []string{"MewPocket", "GoFileMaster", "AnonDrop", "Yukisbox", "Origrid", "Uploadg"}
	}
	return []string{"Uploadg", "MewPocket", "GoFileMaster", "AnonDrop", "Yukisbox", "Origrid"}
}

// hasAnyHostLink reports whether any of the given hosts still has a master link.
func hasAnyHostLink(links map[string]string, hosts []string) bool {
	for _, h := range hosts {
		if links[h] != "" {
			return true
		}
	}
	return false
}

// MasterCopy is one master-archive copy of a recording. AccountKey is the
// non-secret fingerprint of the Uploadg/GoFile account that uploaded it.
type MasterCopy struct {
	Host       string
	Link       string
	AccountKey string
}

// masterOrderCopies returns the preferred download order for a job that may
// have several byte-identical master copies. Quota-free hosts come first to
// preserve Uploadg's per-account daily download allowance; every failure falls
// through immediately to the next copy.
type downloadHostStat struct {
	mu            sync.Mutex
	failures      int
	cooldownUntil time.Time
	ewmaBps       float64
}

var (
	downloadHostStatsMu sync.Mutex
	downloadHostStats   = map[string]*downloadHostStat{}
)

func downloadHostStatFor(host string) *downloadHostStat {
	downloadHostStatsMu.Lock()
	defer downloadHostStatsMu.Unlock()
	st := downloadHostStats[host]
	if st == nil {
		st = &downloadHostStat{}
		downloadHostStats[host] = st
	}
	return st
}

func downloadHostCooling(host string) bool {
	st := downloadHostStatFor(host)
	st.mu.Lock()
	defer st.mu.Unlock()
	return st.cooldownUntil.After(time.Now())
}

func downloadHostSpeedBps(host string) float64 {
	st := downloadHostStatFor(host)
	st.mu.Lock()
	defer st.mu.Unlock()
	if st.cooldownUntil.After(time.Now()) {
		return 0
	}
	return st.ewmaBps
}

func recordDownloadHostFailure(host string, err error) {
	if host == "" {
		return
	}
	// Uploadg quota exhaustion is account-scoped, not a host outage: keep
	// other Uploadg accounts and copies usable.
	if host == "Uploadg" && isUploadgQuotaError(err) {
		return
	}
	st := downloadHostStatFor(host)
	st.mu.Lock()
	st.failures++
	if st.failures >= 3 {
		st.failures = 0
		st.cooldownUntil = time.Now().Add(5 * time.Minute)
	}
	st.mu.Unlock()
}

func recordDownloadHostSuccess(host string, bytes int64, dur time.Duration) {
	if host == "" {
		return
	}
	st := downloadHostStatFor(host)
	st.mu.Lock()
	st.failures = 0
	st.cooldownUntil = time.Time{}
	if bytes > 0 && dur > 0 {
		bps := float64(bytes) / dur.Seconds()
		if st.ewmaBps <= 0 {
			st.ewmaBps = bps
		} else {
			st.ewmaBps = 0.3*bps + 0.7*st.ewmaBps
		}
	}
	st.mu.Unlock()
}

func resetDownloadHostStatsForTest() {
	downloadHostStatsMu.Lock()
	downloadHostStats = map[string]*downloadHostStat{}
	downloadHostStatsMu.Unlock()
}

// knownMasterDownloadHosts lists hosts with an actual downloader switch branch.
// Unsupported historical hosts are never attempted.
var knownMasterDownloadHosts = map[string]bool{
	"AnonDrop": true, "Yukisbox": true, "Uploadg": true, "GoFileMaster": true,
	"MewPocket": true, "Origrid": true, "FreeDL": true,
}

func masterOrderCopies(copies map[string]MasterCopy) []string {
	order := []string{"AnonDrop", "Yukisbox", "Uploadg", "GoFileMaster", "MewPocket", "Origrid", "FreeDL"}
	if _, armed := uploadgQuotaOutageActive(); armed {
		order = []string{"AnonDrop", "Yukisbox", "MewPocket", "GoFileMaster", "Uploadg", "Origrid", "FreeDL"}
	}
	// If AnonDrop has proven slow (>2x slower than Uploadg) and Uploadg is
	// healthy, let the faster quota-limited host go first. With no measured
	// stats yet, the quota-free baseline order is preserved.
	if copies["AnonDrop"].Link != "" && copies["Uploadg"].Link != "" {
		anonFast := downloadHostSpeedBps("AnonDrop")
		upFast := downloadHostSpeedBps("Uploadg")
		if anonFast > 0 && upFast > 2*anonFast && !downloadHostCooling("Uploadg") && !downloadHostCooling("AnonDrop") {
			for i, h := range order {
				if h == "Uploadg" {
					order = append(order[:i], order[i+1:]...)
					break
				}
			}
			for i, h := range order {
				if h == "AnonDrop" {
					order = append(order[:i], order[i+1:]...)
					break
				}
			}
			order = append([]string{"Uploadg", "AnonDrop"}, order...)
		}
	}
	active := make([]string, 0, len(order))
	cooling := make([]string, 0, len(order))
	for _, h := range order {
		if !knownMasterDownloadHosts[h] {
			continue
		}
		if downloadHostCooling(h) {
			cooling = append(cooling, h)
		} else {
			active = append(active, h)
		}
	}
	return append(active, cooling...)
}

func anyCopyRemaining(copies map[string]MasterCopy, hosts []string) bool {
	for _, h := range hosts {
		if c, ok := copies[h]; ok && c.Link != "" {
			return true
		}
	}
	return false
}

// DownloadMaster downloads a recording from one of its master-archive links
// into dest (a file path). This wrapper preserves the historical map-based API
// for tests/live helpers; use DownloadMasterCopies when journal account keys
// are available.
func DownloadMaster(ctx context.Context, links map[string]string, dest, filename, expectedHash string, logf func(string, ...any)) (string, error) {
	copies := make(map[string]MasterCopy, len(links))
	for h, l := range links {
		copies[h] = MasterCopy{Host: h, Link: l}
	}
	copy, err := DownloadMasterCopies(ctx, copies, dest, filename, expectedHash, logf)
	return copy.Host, err
}

// DownloadMasterCopies downloads a recording from any available master copy,
// failing over immediately on a per-host quota/dead/HTML/hash error. It returns
// the copy that actually served the file so the caller can record download
// usage and clear the Uploadg quota breaker only for a real Uploadg read.
func DownloadMasterCopies(ctx context.Context, copies map[string]MasterCopy, dest, filename, expectedHash string, logf func(string, ...any)) (MasterCopy, error) {
	if logf == nil {
		logf = func(string, ...any) {}
	}
	var errs []string
	tried := false
	order := masterOrderCopies(copies)
	for hostIdx, host := range order {
		copy, ok := copies[host]
		if !ok || strings.TrimSpace(copy.Link) == "" {
			continue
		}
		tried = true
		logf("processing: downloading master from %s: %s", host, copy.Link)
		dlStarted := time.Now()
		part := dest + ".part"
		// Keep an existing partial file: downloads resume with Range requests
		// across job retries / host failover. Only a hash mismatch or a
		// permanent/missing-file error discards it.
		var err error
		switch host {
		case "MewPocket":
			err = downloadMewPocket(ctx, copy.Link, part, logf)
		case "GoFileMaster":
			err = downloadGoFileMaster(ctx, copy.Link, part, logf)
		case "AnonDrop":
			err = downloadAnonDrop(ctx, copy.Link, part, logf)
		case "Yukisbox":
			err = downloadYukisbox(ctx, copy.Link, part, logf)
		case "Origrid":
			err = downloadOrigrid(ctx, copy.Link, part, logf)
		case "Uploadg":
			if copy.AccountKey != "" {
				err = downloadUploadgKnownAccount(ctx, copy.Link, filename, part, copy.AccountKey, logf)
			} else {
				err = downloadUploadg(ctx, copy.Link, filename, part, logf)
			}
		case "FreeDL":
			err = downloadFreeDL(ctx, copy.Link, part, logf)
		}
		if err == nil {
			err = verifyDownloadedFile(part, expectedHash)
		}
		if err != nil {
			recordDownloadHostFailure(host, err)
			if isPermanentDownloadError(err) {
				os.Remove(part)
			}
			if isUploadgQuotaError(err) {
				if anyCopyRemaining(copies, order[hostIdx+1:]) {
					errs = append(errs, fmt.Sprintf("%s: %v", host, err))
					logf("processing: %s download refused (quota outage), trying the next master copy: %v", host, err)
					continue
				}
				logf("processing: %s download aborted (quota outage): %v", host, err)
				return MasterCopy{}, fmt.Errorf("download master aborted (%s): %w", host, err)
			}
			errs = append(errs, fmt.Sprintf("%s: %v", host, err))
			logf("processing: %s download failed: %v", host, err)
			continue
		}
		var dlBytes int64
		if st, serr := os.Stat(part); serr == nil {
			dlBytes = st.Size()
		}
		if rnErr := os.Rename(part, dest); rnErr != nil {
			os.Remove(part)
			return MasterCopy{}, fmt.Errorf("rename downloaded file: %w", rnErr)
		}
		recordDownloadHostSuccess(host, dlBytes, time.Since(dlStarted))
		copy.Host = host
		return copy, nil
	}
	if !tried {
		hosts := make([]string, 0, len(copies))
		for h := range copies {
			hosts = append(hosts, h)
		}
		sort.Strings(hosts)
		return MasterCopy{}, fmt.Errorf("no machine-downloadable master link (have: %s)", strings.Join(hosts, ","))
	}
	return MasterCopy{}, fmt.Errorf("all master downloads failed: %s", strings.Join(errs, "; "))
}

// downloadUploadgKnownAccount uses the journaled account fingerprint to pick
// the owning Uploadg token directly, avoiding a full per-token listing scan.
func downloadUploadgKnownAccount(ctx context.Context, shareURL, filename, dest, accountKey string, logf func(string, ...any)) error {
	token := uploadgTokenForAccountKey(accountKey)
	if token == "" {
		return fmt.Errorf("uploadg master owner account %s is not configured", accountKey)
	}
	if uploadgTokenCooling(token) {
		return errUploadgQuotaExhausted
	}
	err := downloadUploadgWithToken(ctx, shareURL, filename, dest, token, logf)
	if err == nil {
		uploadgLastGoodMu.Lock()
		uploadgLastGoodTok = token
		uploadgLastGoodMu.Unlock()
		clearUploadgTokenQuota(token)
		return nil
	}
	if errors.Is(err, errUploadgEntryNotOwned) {
		// Journal fingerprint mismatch (legacy/rotated token): fall back to
		// the full ownership scan once rather than discarding the copy.
		return downloadUploadg(ctx, shareURL, filename, dest, logf)
	}
	if isUploadgQuotaError(err) {
		markUploadgTokenQuota(token)
		markUploadgAccountExhausted(token, logf)
	}
	return err
}

func markUploadgAccountExhausted(token string, logf func(string, ...any)) {
	db := server.GetDBClient()
	if db == nil {
		return
	}
	key := uploader.MasterAccountKey(uploader.MasterQuotaProviderUploadg, token)
	if err := db.MarkMasterAccountExhausted(uploader.MasterQuotaProviderUploadg, key); err != nil {
		if logf != nil {
			logf("processing: could not mark Uploadg account %s exhausted in quota ledger: %v", key, err)
		}
	}
}

func uploadgTokenForAccountKey(accountKey string) string {
	accountKey = strings.TrimSpace(accountKey)
	if accountKey == "" {
		return ""
	}
	for _, tok := range uploader.UploadgDownloadTokens() {
		if uploader.MasterAccountKey(uploader.MasterQuotaProviderUploadg, tok) == accountKey {
			return tok
		}
	}
	return ""
}

// uploadgQuotaBody reports whether a 429 response body is the Uploadg daily
// API download quota error (distinct from a generic rate limit).
func uploadgQuotaBody(b []byte) bool {
	m := strings.ToLower(snippet(b))
	return strings.Contains(m, "pat_download_limit_exceeded") ||
		strings.Contains(m, "daily api download limit")
}

// isPermanentDownloadError reports whether a partial download file is known
// to be unusable and should be deleted instead of resumed on the next attempt.
func isPermanentDownloadError(err error) bool {
	if err == nil {
		return false
	}
	m := strings.ToLower(err.Error())
	for _, needle := range []string{
		"hash mismatch", "not found", "http 404", "http 410", "unrecognized",
		"requires recaptcha", "no download token", "invalid", "recording row missing",
		"returned html instead of video", "link dead", "does not own the file",
	} {
		if strings.Contains(m, needle) {
			return true
		}
	}
	return false
}

// progressReader logs transfer progress about once a minute while copying a
// large master file, so the node log shows live progress for each job.
type progressReader struct {
	r     io.Reader
	done  int64
	total int64
	label string
	logf  func(string, ...any)
	last  time.Time
	start time.Time
}

func (p *progressReader) Read(b []byte) (int, error) {
	n, err := p.r.Read(b)
	p.done += int64(n)
	now := time.Now()
	if p.logf != nil && now.Sub(p.last) >= 60*time.Second {
		p.last = now
		if p.total > 0 {
			p.logf("processing: %s download progress %.0f/%.0f MB (%.0f%%)", p.label,
				float64(p.done)/1048576, float64(p.total)/1048576, 100*float64(p.done)/float64(p.total))
		} else {
			p.logf("processing: %s download progress %.0f MB", p.label, float64(p.done)/1048576)
		}
	}
	return n, err
}

// resumableStream downloads rawURL into dest, continuing an existing partial
// file with Range requests when the server supports it.
func resumableStream(ctx context.Context, client *http.Client, rawURL, dest string, headers map[string]string, logf func(string, ...any), label string) error {
	if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
		return err
	}
	var written int64
	var f *os.File
	if st, err := os.Stat(dest); err == nil && st.Size() > 0 {
		f, err = os.OpenFile(dest, os.O_RDWR|os.O_APPEND, 0o644)
		if err != nil {
			return err
		}
		written = st.Size()
	} else {
		var err error
		f, err = os.Create(dest)
		if err != nil {
			return err
		}
	}
	defer f.Close()

	var total int64 = -1
	for attempt := 0; attempt < 500; attempt++ {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
		if err != nil {
			return err
		}
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		if written > 0 {
			req.Header.Set("Range", fmt.Sprintf("bytes=%d-", written))
		}
		resp, err := client.Do(req)
		if err != nil {
			return err
		}
		if resp.StatusCode == http.StatusRequestedRangeNotSatisfiable && total > 0 && written == total {
			resp.Body.Close()
			break
		}
		if resp.StatusCode != 200 && resp.StatusCode != 206 {
			b, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
			resp.Body.Close()
			return fmt.Errorf("HTTP %d: %s", resp.StatusCode, snippet(b))
		}
		if resp.StatusCode == 206 {
			var rs, re, rt int64
			if cr := resp.Header.Get("Content-Range"); cr != "" {
				if _, perr := fmt.Sscanf(cr, "bytes %d-%d/%d", &rs, &re, &rt); perr == nil && rt > 0 {
					if rs != written {
						resp.Body.Close()
						return fmt.Errorf("range mismatch: server started at %d, wrote %d", rs, written)
					}
					total = rt
				}
			}
		} else if total < 0 {
			if cl := resp.Header.Get("Content-Length"); cl != "" {
				if n, perr := strconv.ParseInt(cl, 10, 64); perr == nil && n > 0 {
					total = written + n
				}
			}
		}
		if resp.StatusCode == 200 && written > 0 {
			if _, serr := f.Seek(0, io.SeekStart); serr != nil {
				resp.Body.Close()
				return serr
			}
			if terr := f.Truncate(0); terr != nil {
				resp.Body.Close()
				return terr
			}
			written = 0
			total = -1
			if cl := resp.Header.Get("Content-Length"); cl != "" {
				if n, perr := strconv.ParseInt(cl, 10, 64); perr == nil && n > 0 {
					total = n
				}
			}
		}
		pr := &progressReader{r: resp.Body, total: total, label: label, logf: logf, last: time.Now(), start: time.Now()}
		pr.done = written
		n, copyErr := io.Copy(f, pr)
		resp.Body.Close()
		written += n
		if copyErr != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			return fmt.Errorf("stream: %w", copyErr)
		}
		if total > 0 {
			if written >= total {
				break
			}
			if n == 0 {
				return fmt.Errorf("stalled at %d/%d bytes", written, total)
			}
			continue
		}
		if resp.StatusCode == 200 {
			break
		}
		return fmt.Errorf("206 response without a total size")
	}
	if total > 0 && written != total {
		return fmt.Errorf("incomplete: wrote %d of %d bytes", written, total)
	}
	return f.Close()
}

func verifyDownloadedFile(path, expectedHash string) error {
	st, err := os.Stat(path)
	if err != nil {
		return err
	}
	if st.Size() == 0 {
		return fmt.Errorf("downloaded file is empty")
	}
	if expectedHash == "" {
		return nil
	}
	// The pipeline's file_hash is internal.FastFileHash (sha256 of first 64KB +
	// last 64KB + file size — see channel/pipeline.go), NOT a full-file sha256.
	// Real recordings therefore always mismatched a full-file sha256 here
	// (observed live: every node-6 job failed "sha256 mismatch" while the
	// Uploadg copy was intact). Compare the fast hash first; fall back to full
	// sha256 for callers/tests that pass a real sha256.
	if got, ferr := internal.FastFileHash(path); ferr == nil && strings.EqualFold(got, expectedHash) {
		return nil
	}
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return err
	}
	full := hex.EncodeToString(h.Sum(nil))
	if !strings.EqualFold(full, expectedHash) {
		return fmt.Errorf("hash mismatch (size %d): got %s want %s", st.Size(), full[:16], expectedHash[:minInt(16, len(expectedHash))])
	}
	return nil
}

// ── Origrid ─────────────────────────────────────────────────────────────────
//
// The public page https://origrid.io/d/<id> embeds a signed download token;
// GET https://origrid.io/dl/<token> redirects to the file (supports Range).

var origridTokenRe = regexp.MustCompile(`token:"([^"]+)"`)

func downloadOrigrid(ctx context.Context, pageURL, dest string, logf func(string, ...any)) error {
	u, err := url.Parse(pageURL)
	if err != nil {
		return fmt.Errorf("parse origrid link: %w", err)
	}
	id := strings.Trim(strings.Trim(u.Path, "/"), " ")
	if i := strings.LastIndex(id, "/"); i >= 0 {
		id = id[i+1:]
	}
	if id == "" {
		return fmt.Errorf("origrid link has no file id: %s", pageURL)
	}
	page := "https://origrid.io/d/" + id

	client := &http.Client{Timeout: 30 * time.Second}
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, page, nil)
	req.Header.Set("User-Agent", browserUA)
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("origrid page: %w", err)
	}
	html, _ := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	resp.Body.Close()
	if resp.StatusCode != 200 {
		return fmt.Errorf("origrid page HTTP %d", resp.StatusCode)
	}
	m := origridTokenRe.FindSubmatch(html)
	if len(m) < 2 {
		return fmt.Errorf("origrid page has no download token")
	}
	token := string(m[1])

	dlURL := "https://origrid.io/dl/" + token
	return resumableStream(ctx, &http.Client{Timeout: 0}, dlURL, dest, map[string]string{
		"User-Agent": browserUA,
		"Referer":    page,
	}, logf, "Origrid")
}

// ── Uploadg ─────────────────────────────────────────────────────────────────
//
// Share links are https://uploadg.com/drive/s/<hash>. Downloading requires
// the share-gate flow the web client uses:
//   1. GET the share page → csrf_token + session cookies
//   2. GET  /api/v1/share-gate/challenge?hash=<hash>      → PoW challenge
//   3. solve sha256(salt + number) == challenge (number <= maxnumber)
//   4. POST /api/v1/share-gate/verify                     → verified
//   5. POST /api/v1/shareable-links/<hash>/download-ticket → ticket + waitSeconds
//   6. entry hash from /api/v1/file-entries?hash=<hash>
//   7. GET  /api/v1/file-entries/download/<entryHash>?download_ticket=… → CDN

var (
	uploadgCSRFRe = regexp.MustCompile(`csrf_token":"([^"]+)"`)
	uploadgHashRe = regexp.MustCompile(`uploadg\.com/drive/s/([A-Za-z0-9]+)`)
)

type uploadgClient struct {
	base      string
	hash      string
	token     string
	csrf      string
	ua        string
	useHelper bool
	ctx       context.Context
	client    *http.Client
}

// uploadgGateChallenge is the /share-gate/challenge response. In
// unified_turnstile mode the server also announces requireTurnstile and the
// Cloudflare Turnstile sitekey the web client renders before verify.
type uploadgGateChallenge struct {
	Algorithm        string `json:"algorithm"`
	Challenge        string `json:"challenge"`
	Salt             string `json:"salt"`
	MaxNumber        int    `json:"maxnumber"`
	Signature        string `json:"signature"`
	Expires          int64  `json:"expires"`
	GateMode         string `json:"gateMode"`
	RequireTurnstile bool   `json:"requireTurnstile"`
	TurnstileSiteKey string `json:"turnstileSiteKey"`
}

// uploadgTurnstileRequired parses a 422 turnstile_required verify response
// and returns the Turnstile sitekey it advertises.
func uploadgTurnstileRequired(status int, body []byte) (string, bool) {
	if status != http.StatusUnprocessableEntity {
		return "", false
	}
	var out struct {
		Code             string `json:"code"`
		RequireTurnstile bool   `json:"requireTurnstile"`
		TurnstileSiteKey string `json:"turnstileSiteKey"`
		Challenge        struct {
			RequireTurnstile bool   `json:"requireTurnstile"`
			TurnstileSiteKey string `json:"turnstileSiteKey"`
		} `json:"challenge"`
	}
	if err := json.Unmarshal(body, &out); err != nil {
		return "", false
	}
	if out.Code != "turnstile_required" && !out.RequireTurnstile && !out.Challenge.RequireTurnstile {
		return "", false
	}
	key := strings.TrimSpace(out.TurnstileSiteKey)
	if key == "" {
		key = strings.TrimSpace(out.Challenge.TurnstileSiteKey)
	}
	return key, true
}

func (c *uploadgClient) do(method, rawPath string, body io.Reader, headers map[string]string) (*http.Response, []byte, error) {
	var data []byte
	if body != nil {
		data, _ = io.ReadAll(body)
	}
	if c.useHelper {
		resp, b, _, err := c.doViaCF(method, rawPath, data, headers)
		if err != nil {
			return nil, nil, err
		}
		return resp, b, nil
	}
	var bodyReader io.Reader
	if body != nil {
		bodyReader = bytes.NewReader(data)
	}
	req, err := http.NewRequest(method, rawPath, bodyReader)
	if err != nil {
		return nil, nil, err
	}
	ua := c.ua
	if ua == "" {
		ua = browserUA
	}
	req.Header.Set("User-Agent", ua)
	req.Header.Set("Origin", "https://uploadg.com")
	req.Header.Set("Referer", "https://uploadg.com/drive/s/"+c.hash)
	if c.csrf != "" {
		req.Header.Set("X-CSRF-TOKEN", c.csrf)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := c.client.Do(req)
	if err != nil {
		return nil, nil, err
	}
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	resp.Body.Close()
	if uploadgIsCFChallenge(resp.StatusCode, resp.Header, b) {
		hresp, hb, via, herr := c.doViaCF(method, rawPath, data, headers)
		if herr != nil {
			return nil, nil, fmt.Errorf("uploadg cloudflare fallback: %w", herr)
		}
		if via == "proxy" || via == "stealthy-proxy" {
			c.useHelper = true
		}
		return hresp, hb, nil
	}
	return resp, b, nil
}

// uploadgDownloadMu serializes Uploadg master downloads. Uploadg's download
// ticket flow is account-scoped server-side: with several workers downloading
// different recordings at once the API handed back another job's file (size and
// hash exactly matched a concurrently-downloading recording — observed live on
// node-6, where every worker got the newest ticket's file). One download at a
// time keeps each ticket bound to its own file.
var uploadgDownloadMu sync.Mutex

// Downloads can run concurrently now that entries are matched by filename
// (the old cross-talk was the unfiltered /file-entries list returning another
// upload's entry, not the ticket itself). PROCESSOR_SERIAL_DOWNLOADS=1 keeps
// the old one-at-a-time behaviour as an escape hatch.
func uploadgSerialDownloads() bool {
	v := strings.ToLower(strings.TrimSpace(os.Getenv("PROCESSOR_SERIAL_DOWNLOADS")))
	return v == "1" || v == "true" || v == "yes"
}

// findEntryHash locates the Drive entry hash for a recording filename. The
// list API has no working name/hash filter, so page through entries and match
// the exact stored name.
func (c *uploadgClient) findEntryHash(filename string, auth map[string]string) (string, error) {
	type entry struct {
		Hash string `json:"hash"`
		Name string `json:"name"`
	}
	for page := 1; page <= 25; page++ {
		path := fmt.Sprintf("%s/file-entries?per_page=100&page=%d", c.base, page)
		resp, body, err := c.do(http.MethodGet, path, nil, auth)
		if err != nil {
			return "", fmt.Errorf("uploadg list entries: %w", err)
		}
		if resp.StatusCode != 200 {
			return "", fmt.Errorf("uploadg list entries HTTP %d: %s", resp.StatusCode, snippet(body))
		}
		var out struct {
			Pagination struct {
				Data []entry `json:"data"`
			} `json:"pagination"`
		}
		if err := json.Unmarshal(body, &out); err != nil {
			return "", fmt.Errorf("uploadg list entries decode: %w", err)
		}
		if len(out.Pagination.Data) == 0 {
			break
		}
		for _, e := range out.Pagination.Data {
			if e.Hash != "" && (filename == "" || e.Name == filename) {
				return e.Hash, nil
			}
		}
		if len(out.Pagination.Data) < 100 {
			break // last page
		}
	}
	return "", fmt.Errorf("uploadg file entry not found for %q", filename)
}

// errUploadgEntryNotOwned means the file lives in a different Uploadg account
// than the token we tried — the caller should try the next account's token.
var errUploadgEntryNotOwned = errors.New("uploadg: entry belongs to another account")

// Per-token daily-quota cooldown: the API download limit is per account, so one
// exhausted token must not stop the others.
var (
	uploadgTokenQuotaMu sync.Mutex
	uploadgTokenQuota   = map[string]time.Time{}
	uploadgLastGoodMu   sync.Mutex
	uploadgLastGoodTok  string
)

// earliestCooldownToken returns the cooling token whose cooldown ends first.
func earliestCooldownToken(order []string) (string, bool) {
	uploadgTokenQuotaMu.Lock()
	defer uploadgTokenQuotaMu.Unlock()
	best := ""
	var bestUntil time.Time
	for _, t := range order {
		until, ok := uploadgTokenQuota[t]
		if !ok {
			continue
		}
		if best == "" || until.Before(bestUntil) {
			best, bestUntil = t, until
		}
	}
	return best, best != ""
}

func uploadgTokenCooling(token string) bool {
	uploadgTokenQuotaMu.Lock()
	defer uploadgTokenQuotaMu.Unlock()
	until, ok := uploadgTokenQuota[token]
	return ok && until.After(time.Now())
}

func markUploadgTokenQuota(token string) {
	// Reset at the next UTC midnight (+5m slack) — the provider's daily window.
	now := time.Now().UTC()
	reset := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC).Add(24*time.Hour + 5*time.Minute)
	uploadgTokenQuotaMu.Lock()
	uploadgTokenQuota[token] = reset
	uploadgTokenQuotaMu.Unlock()
}

func clearUploadgTokenQuota(token string) {
	uploadgTokenQuotaMu.Lock()
	delete(uploadgTokenQuota, token)
	uploadgTokenQuotaMu.Unlock()
}

// uploadgProbeDirectOwner checks whether Uploadg serves the entry through the
// direct owner endpoint with only the Bearer token (no share gate, no ticket).
// It requests a single byte and reports ok when media comes back, quota when
// the account's daily API download limit is exhausted, and a descriptive error
// for any other refusal so the caller can fall back to the share-gate flow.
func uploadgProbeDirectOwner(ctx context.Context, rawURL, token, hash, ua string) (ok, quota bool, err error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL+"?_download_probe=1", nil)
	if err != nil {
		return false, false, err
	}
	if ua == "" {
		ua = browserUA
	}
	req.Header.Set("User-Agent", ua)
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Referer", "https://uploadg.com/drive/s/"+hash)
	req.Header.Set("Range", "bytes=0-0")
	req.Header.Set("Accept", "*/*")
	client := &http.Client{
		Timeout: 60 * time.Second,
		Transport: &http.Transport{
			DialContext: uploader.DohDialContext,
		},
	}
	resp, err := client.Do(req)
	if err != nil {
		return false, false, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
	if resp.StatusCode == http.StatusTooManyRequests && uploadgQuotaBody(body) {
		return false, true, nil
	}
	ct := strings.ToLower(strings.TrimSpace(resp.Header.Get("Content-Type")))
	media := resp.StatusCode == http.StatusOK || resp.StatusCode == http.StatusPartialContent
	if !media || strings.HasPrefix(ct, "text/html") || strings.Contains(ct, "application/json") {
		return false, false, fmt.Errorf("HTTP %d: %s", resp.StatusCode, snippet(body))
	}
	return true, false, nil
}

// Uploadg file-entry listing cache used for quota-cooled tokens.
//
// A master is downloadable only by the account that owns it. When one account
// (typically the legacy token) is in daily download-quota cooldown, checking
// that account's ownership via a cached listing avoids burning 8 active-token
// /file-entries scans on every old backlog job just to rediscover the same
// "owned by legacy, quota cooling" result. Misses are safe: the caller falls
// through to the regular per-token path and still classifies the outcome as an
// owner-quota deferral when a cooled token might own the file.
const uploadgEntriesCacheTTL = 5 * time.Minute

type uploadgEntriesCacheEntry struct {
	entries map[string]string // filename -> entry hash
	fetched time.Time
}

var (
	uploadgEntriesCacheMu sync.Mutex
	uploadgEntriesCache   = map[string]uploadgEntriesCacheEntry{}
)

func uploadgListEntries(c *uploadgClient, auth map[string]string) (map[string]string, error) {
	type entry struct {
		Hash string `json:"hash"`
		Name string `json:"name"`
	}
	entries := map[string]string{}
	for page := 1; page <= 25; page++ {
		path := fmt.Sprintf("%s/file-entries?per_page=100&page=%d", c.base, page)
		resp, body, err := c.do(http.MethodGet, path, nil, auth)
		if err != nil {
			return nil, fmt.Errorf("uploadg list entries: %w", err)
		}
		if resp.StatusCode != 200 {
			return nil, fmt.Errorf("uploadg list entries HTTP %d: %s", resp.StatusCode, snippet(body))
		}
		var out struct {
			Pagination struct {
				Data []entry `json:"data"`
			} `json:"pagination"`
		}
		if err := json.Unmarshal(body, &out); err != nil {
			return nil, fmt.Errorf("uploadg list entries decode: %w", err)
		}
		for _, e := range out.Pagination.Data {
			if e.Hash != "" && e.Name != "" {
				entries[e.Name] = e.Hash
			}
		}
		if len(out.Pagination.Data) < 100 {
			break
		}
	}
	return entries, nil
}

// uploadgCachedOwnership reports whether a quota-cooled token owns filename,
// using a short-lived cached entry listing. Returning owned=true lets the
// caller defer the job immediately without trying every active token.
func uploadgCachedOwnership(ctx context.Context, shareURL, filename, token string) (bool, error) {
	uploadgEntriesCacheMu.Lock()
	ce, ok := uploadgEntriesCache[token]
	if ok && ce.fetched.Add(uploadgEntriesCacheTTL).After(time.Now()) {
		_, owned := ce.entries[filename]
		uploadgEntriesCacheMu.Unlock()
		return owned, nil
	}
	uploadgEntriesCacheMu.Unlock()

	m := uploadgHashRe.FindStringSubmatch(shareURL)
	if len(m) < 2 {
		return false, fmt.Errorf("unrecognized uploadg share link: %s", shareURL)
	}
	jar, _ := cookiejar.New(nil)
	c := &uploadgClient{
		base:  "https://uploadg.com/api/v1",
		hash:  m[1],
		token: token,
		ua:    browserUA,
		ctx:   ctx,
		client: &http.Client{
			Jar:     jar,
			Timeout: 60 * time.Second,
		},
	}
	resp, html, err := c.do(http.MethodGet, "https://uploadg.com/", nil, map[string]string{"Accept": "text/html"})
	if err != nil || resp.StatusCode != 200 {
		resp, html, err = c.do(http.MethodGet, "https://uploadg.com/drive/s/"+c.hash, nil, map[string]string{"Accept": "text/html"})
	}
	if err != nil {
		return false, fmt.Errorf("uploadg owner check share page: %w", err)
	}
	if resp.StatusCode != 200 {
		return false, fmt.Errorf("uploadg owner check share page HTTP %d", resp.StatusCode)
	}
	if cm := uploadgCSRFRe.FindSubmatch(html); len(cm) >= 2 {
		c.csrf = string(cm[1])
	}
	auth := map[string]string{
		"Authorization": "Bearer " + c.token,
		"Content-Type":  "application/json",
		"Accept":        "application/json",
	}
	entries, err := uploadgListEntries(c, auth)
	if err != nil {
		return false, err
	}
	uploadgEntriesCacheMu.Lock()
	uploadgEntriesCache[token] = uploadgEntriesCacheEntry{entries: entries, fetched: time.Now()}
	uploadgEntriesCacheMu.Unlock()
	_, owned := entries[filename]
	return owned, nil
}

// downloadUploadg pulls a master from Uploadg trying the configured accounts in
// turn: the token that last worked goes first, then the others. A token whose
// daily download quota is spent is marked for the rest of the UTC day and
// skipped; a token that simply does not own the file (Uploadg's entry listing
// is per account) is passed over too.
func downloadUploadg(ctx context.Context, shareURL, filename, dest string, logf func(string, ...any)) error {
	tokens := uploader.UploadgDownloadTokens()
	if len(tokens) == 0 {
		return fmt.Errorf("uploadg: no token configured (UPLOADG_TOKEN)")
	}
	// Sticky order: last successful token first.
	uploadgLastGoodMu.Lock()
	lastGood := uploadgLastGoodTok
	uploadgLastGoodMu.Unlock()
	order := make([]string, 0, len(tokens))
	if lastGood != "" {
		for _, t := range tokens {
			if t == lastGood {
				order = append(order, t)
				break
			}
		}
	}
	for _, t := range tokens {
		if len(order) == 0 || t != lastGood {
			order = append(order, t)
		}
	}

	// If every account is in quota cooldown, probe the one whose cooldown ends
	// first: the provider's reset does not have to land on UTC midnight, and
	// this function is only reached once per worker cooldown when the breaker is
	// armed — answering "exhausted" without a request would re-arm the breaker
	// and never re-test a recovered account until midnight UTC.
	cooling := 0
	for _, t := range order {
		if uploadgTokenCooling(t) {
			cooling++
		}
	}
	if cooling == len(order) {
		if tok, ok := earliestCooldownToken(order); ok {
			clearUploadgTokenQuota(tok)
		}
	}

	// Fast path for cooled accounts (usually the legacy upload account): check
	// their cached listing first so old backlog jobs defer immediately instead
	// of scanning every active account's /file-entries pages.
	for _, tok := range order {
		if !uploadgTokenCooling(tok) {
			continue
		}
		if owned, oerr := uploadgCachedOwnership(ctx, shareURL, filename, tok); oerr == nil && owned {
			logf("processing: uploadg cooled account owns %s — deferring this job (other accounts stay usable)", filename)
			return errUploadgOwnerQuotaDeferred
		}
	}

	var lastErr error
	quotaSeen := false
	ownedSeen := false
	coolingSkipped := 0
	for i, tok := range order {
		if uploadgTokenCooling(tok) {
			coolingSkipped++
			continue
		}
		err := downloadUploadgWithToken(ctx, shareURL, filename, dest, tok, logf)
		if err == nil {
			uploadgLastGoodMu.Lock()
			uploadgLastGoodTok = tok
			uploadgLastGoodMu.Unlock()
			clearUploadgTokenQuota(tok)
			return nil
		}
		if errors.Is(err, errUploadgEntryNotOwned) {
			ownedSeen = true
			logf("processing: uploadg token #%d does not own %s — trying the next account", i+1, filename)
			continue
		}
		if isUploadgQuotaError(err) {
			markUploadgTokenQuota(tok)
			markUploadgAccountExhausted(tok, logf)
			quotaSeen = true
			// Say what actually happens next: the old unconditional "trying the
			// next account" was misleading when only one token was configured
			// and the download aborted immediately.
			remaining := 0
			for j := i + 1; j < len(order); j++ {
				if !uploadgTokenCooling(order[j]) {
					remaining++
				}
			}
			if remaining > 0 {
				logf("processing: uploadg token #%d/%d daily download quota exhausted — trying next account (%d left)", i+1, len(order), remaining)
			} else {
				logf("processing: uploadg token #%d/%d daily download quota exhausted — no other account available", i+1, len(order))
			}
			continue
		}
		return err
	}
	return uploadgDownloadOutcome(ownedSeen, quotaSeen, coolingSkipped, lastErr, filename)
}

// uploadgDownloadOutcome classifies the aggregate result of trying every
// configured Uploadg token for one file.
//
// The distinction matters: if some tokens plainly said "not mine" while a
// cooled token might own the file, only THIS job waits for that account's
// quota — other Uploadg accounts remain usable for other recordings. The
// global outage breaker is armed only when no token could serve the download
// and none ruled itself out by ownership.
func uploadgDownloadOutcome(ownedSeen, quotaSeen bool, coolingSkipped int, lastErr error, filename string) error {
	if quotaSeen && !ownedSeen {
		// Every account we could use is out of quota for today.
		return errUploadgQuotaExhausted
	}
	if lastErr != nil {
		return lastErr
	}
	if ownedSeen && (quotaSeen || coolingSkipped > 0) {
		return errUploadgOwnerQuotaDeferred
	}
	if ownedSeen {
		return fmt.Errorf("uploadg file entry not found in any configured account for %q", filename)
	}
	return fmt.Errorf("uploadg download failed")
}

func downloadUploadgWithToken(ctx context.Context, shareURL, filename, dest, token string, logf func(string, ...any)) error {
	if uploadgSerialDownloads() {
		uploadgDownloadMu.Lock()
		defer uploadgDownloadMu.Unlock()
	}

	m := uploadgHashRe.FindStringSubmatch(shareURL)
	if len(m) < 2 {
		return fmt.Errorf("unrecognized uploadg share link: %s", shareURL)
	}
	jar, _ := cookiejar.New(nil)
	c := &uploadgClient{
		base:  "https://uploadg.com/api/v1",
		hash:  m[1],
		token: token,
		ua:    browserUA,
		ctx:   ctx,
		client: &http.Client{
			Jar:     jar,
			Timeout: 60 * time.Second,
		},
	}

	// 1. Bootstrap csrf_token + session cookies from the root page first.
	// Uploadg returns HTTP 403 on /drive/s/<hash> for datacenter IPs while
	// both "/" and the authenticated /api/v1/* endpoints return HTTP 200.
	resp, html, err := c.do(http.MethodGet, "https://uploadg.com/", nil, map[string]string{"Accept": "text/html"})
	if err != nil || resp.StatusCode != 200 {
		resp, html, err = c.do(http.MethodGet, "https://uploadg.com/drive/s/"+c.hash, nil, map[string]string{"Accept": "text/html"})
	}
	if err != nil {
		return fmt.Errorf("uploadg share page: %w", err)
	}
	if resp.StatusCode != 200 {
		return fmt.Errorf("uploadg share page HTTP %d", resp.StatusCode)
	}
	if cm := uploadgCSRFRe.FindSubmatch(html); len(cm) >= 2 {
		c.csrf = string(cm[1])
	}

	auth := map[string]string{
		"Authorization": "Bearer " + c.token,
		"Content-Type":  "application/json",
		"Accept":        "application/json",
	}

	// 1b. Ownership check FIRST: the /file-entries listing is per account, so a
	// token that does not own this recording fails here with one cheap call —
	// before spending a share-gate challenge/verify/ticket round on it. The
	// multi-token dispatcher then moves on to the next account's token.
	entryHash, err := c.findEntryHash(filename, auth)
	if err != nil {
		if strings.Contains(err.Error(), "file entry not found") {
			return errUploadgEntryNotOwned
		}
		return err
	}

	// Direct owner download first: Uploadg serves
	// /file-entries/download/<entryHash> to the owning account's Bearer token
	// without the share gate (no PoW, no Turnstile, no ticket). This is the
	// only path that works from datacenter IPs (GitHub Actions), where
	// Cloudflare Turnstile client-side answers 600010 even in a headed Chrome.
	// The share-gate flow below stays as fallback if the direct route is
	// refused (e.g. a policy change that requires a ticket).
	dlURLBase := fmt.Sprintf("%s/file-entries/download/%s", c.base, url.PathEscape(entryHash))
	directOK, directQuota, probeErr := uploadgProbeDirectOwner(ctx, dlURLBase, c.token, c.hash, c.ua)
	if directQuota {
		return errUploadgQuotaExhausted
	}
	if directOK {
		logf("processing: uploadg direct owner download available — skipping share-gate/Turnstile")
	} else if probeErr != nil {
		logf("processing: uploadg direct owner download unavailable (%v) — falling back to share gate", probeErr)
	}

	if !directOK {
		// 2-4. challenge → proof of work → verify. Uploadg's share gate now runs
		// in unified_turnstile mode: the challenge announces requireTurnstile and
		// verify rejects a token-less body with HTTP 422 turnstile_required.
		fetchChallenge := func() (uploadgGateChallenge, error) {
			resp, body, err := c.do(http.MethodGet, c.base+"/share-gate/challenge?hash="+url.QueryEscape(c.hash), nil, auth)
			if err != nil {
				return uploadgGateChallenge{}, fmt.Errorf("uploadg challenge: %w", err)
			}
			if resp.StatusCode != 200 {
				return uploadgGateChallenge{}, fmt.Errorf("uploadg challenge HTTP %d: %s", resp.StatusCode, snippet(body))
			}
			var ch uploadgGateChallenge
			if err := json.Unmarshal(body, &ch); err != nil {
				return uploadgGateChallenge{}, fmt.Errorf("decode uploadg challenge: %w", err)
			}
			return ch, nil
		}
		solveChallenge := func(ch uploadgGateChallenge) (int, error) {
			target, err := hex.DecodeString(ch.Challenge)
			if err != nil {
				return -1, fmt.Errorf("uploadg challenge hex: %w", err)
			}
			for i := 0; i <= ch.MaxNumber; i++ {
				h := sha256.Sum256([]byte(ch.Salt + strconv.Itoa(i)))
				if string(h[:]) == string(target) {
					return i, nil
				}
			}
			return -1, fmt.Errorf("uploadg proof-of-work not solved within %d", ch.MaxNumber)
		}
		postVerify := func(ch uploadgGateChallenge, number int, turnstileToken string) (*http.Response, []byte, error) {
			payload := map[string]any{
				"salt": ch.Salt, "challenge": ch.Challenge, "number": number,
				"signature": ch.Signature, "expires": ch.Expires, "hash": c.hash,
				"botd": map[string]any{"bot": false, "kind": "none"},
			}
			if turnstileToken != "" {
				payload["turnstileToken"] = turnstileToken
			}
			verifyBody, _ := json.Marshal(payload)
			return c.do(http.MethodPost, c.base+"/share-gate/verify", strings.NewReader(string(verifyBody)), auth)
		}
		// solveVerify runs challenge + PoW + verify with the given Turnstile token.
		solveVerify := func(turnstileToken string) (*http.Response, []byte, error) {
			ch, cerr := fetchChallenge()
			if cerr != nil {
				return nil, nil, cerr
			}
			number, serr := solveChallenge(ch)
			if serr != nil {
				return nil, nil, serr
			}
			resp, body, verr := postVerify(ch, number, turnstileToken)
			if verr != nil {
				return nil, nil, fmt.Errorf("uploadg verify: %w", verr)
			}
			return resp, body, nil
		}

		ch, err := fetchChallenge()
		if err != nil {
			return err
		}
		turnstileToken := ""
		if ch.RequireTurnstile || strings.TrimSpace(ch.TurnstileSiteKey) != "" {
			sitekey := strings.TrimSpace(ch.TurnstileSiteKey)
			logf("processing: uploadg share gate requires Turnstile — minting a token")
			token, terr := uploadgGetTurnstileToken(ctx, sitekey)
			if terr != nil {
				return fmt.Errorf("uploadg turnstile: %w", terr)
			}
			turnstileToken = token
			// The token is minted after ~40s in the browser; solveVerify fetches a
			// fresh challenge + PoW so the expiry window starts now.
		}
		resp, body, err := solveVerify(turnstileToken)
		if err != nil {
			return err
		}
		if resp.StatusCode != 200 {
			// The share-gate verify endpoint 429s with {"message":"Too Many
			// Attempts."} while the account's daily download quota is exhausted —
			// surface the quota sentinel so the worker breaker pauses claiming
			// instead of cycling every job's attempts against a hard daily limit.
			if resp.StatusCode == http.StatusTooManyRequests && strings.Contains(strings.ToLower(snippet(body)), "too many attempts") {
				return errUploadgQuotaExhausted
			}
			// The gate can demand Turnstile even when the challenge did not announce
			// it; mint a token and retry verify once.
			if sitekey, required := uploadgTurnstileRequired(resp.StatusCode, body); required && turnstileToken == "" {
				if sitekey == "" {
					sitekey = strings.TrimSpace(ch.TurnstileSiteKey)
				}
				logf("processing: uploadg verify requires Turnstile (HTTP %d) — minting a token and retrying", resp.StatusCode)
				token, terr := uploadgGetTurnstileToken(ctx, sitekey)
				if terr != nil {
					return fmt.Errorf("uploadg turnstile: %w", terr)
				}
				turnstileToken = token
				resp, body, err = solveVerify(turnstileToken)
				if err != nil {
					return err
				}
			}
		}
		if resp.StatusCode != 200 {
			return fmt.Errorf("uploadg verify HTTP %d: %s", resp.StatusCode, snippet(body))
		}

		// 5. download ticket
		resp, body, err = c.do(http.MethodPost, c.base+"/shareable-links/"+url.QueryEscape(c.hash)+"/download-ticket", strings.NewReader("{}"), auth)
		if err != nil {
			return fmt.Errorf("uploadg ticket: %w", err)
		}
		if resp.StatusCode != 200 {
			return fmt.Errorf("uploadg ticket HTTP %d: %s", resp.StatusCode, snippet(body))
		}
		var ticket struct {
			Ticket      string `json:"ticket"`
			WaitSeconds int    `json:"waitSeconds"`
		}
		if err := json.Unmarshal(body, &ticket); err != nil || ticket.Ticket == "" {
			return fmt.Errorf("uploadg ticket missing in response: %s", snippet(body))
		}

		// (entryHash was resolved up front by the ownership check.)

		// The share gate enforces a short wait between ticket and download.
		if ticket.WaitSeconds > 0 && ticket.WaitSeconds < 60 {
			time.Sleep(time.Duration(ticket.WaitSeconds+1) * time.Second)
		}
		dlURLBase = fmt.Sprintf("%s/file-entries/download/%s?download_ticket=%s",
			c.base, url.PathEscape(entryHash), url.QueryEscape(ticket.Ticket))
	} // end share-gate fallback

	// 7. download (the API redirects to the CDN; keep cookies + Bearer).
	// The CDN sometimes answers 206 Partial Content with only part of the file
	// (or a short body), which previously passed io.Copy as "complete" and
	// produced a silently truncated master (hash mismatch — observed live on
	// node-6). Download with Range requests, require Content-Range/Content-
	// Length completeness, and resume from the bytes already written until the
	// whole file is on disk.
	dlClient := &http.Client{
		Jar:     jar,
		Timeout: 0,
		Transport: &http.Transport{
			DialContext: uploader.DohDialContext,
		},
	}
	if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
		return err
	}
	var written int64
	var f *os.File
	if st, statErr := os.Stat(dest); statErr == nil && st.Size() > 0 {
		// Resume the partial download from a previous attempt/session.
		f, err = os.OpenFile(dest, os.O_RDWR|os.O_APPEND, 0o644)
		if err != nil {
			return err
		}
		written = st.Size()
	} else {
		f, err = os.Create(dest)
		if err != nil {
			return err
		}
	}
	defer f.Close()
	total := int64(-1)
	proxyURL := ""
	proxyTried := false

	for attempt := 0; attempt < 500; attempt++ {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		nonce := fmt.Sprintf("%d-%.8x", time.Now().UnixMilli(), time.Now().UnixNano()&0xffffffff)
		sep := "?"
		if strings.Contains(dlURLBase, "?") {
			sep = "&"
		}
		dlURL := dlURLBase + sep + "_download_nonce=" + nonce
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, dlURL, nil)
		if err != nil {
			return err
		}
		ua := c.ua
		if ua == "" {
			ua = browserUA
		}
		req.Header.Set("User-Agent", ua)
		req.Header.Set("Authorization", "Bearer "+c.token)
		req.Header.Set("Referer", "https://uploadg.com/drive/s/"+c.hash)
		if written > 0 {
			req.Header.Set("Range", fmt.Sprintf("bytes=%d-", written))
		}
		reqStart := time.Now()
		resp2, err := dlClient.Do(req)
		if err != nil {
			return fmt.Errorf("uploadg download: %w", err)
		}
		if resp2.StatusCode == http.StatusRequestedRangeNotSatisfiable && total > 0 && written == total {
			resp2.Body.Close()
			break
		}
		ctHTML := strings.HasPrefix(strings.ToLower(strings.TrimSpace(resp2.Header.Get("Content-Type"))), "text/html")
		if resp2.StatusCode != 200 && resp2.StatusCode != 206 || ctHTML {
			b, _ := io.ReadAll(io.LimitReader(resp2.Body, 4096))
			resp2.Body.Close()
			// Daily download quota: fail fast with the quota sentinel so the
			// worker breaker engages instead of retrying for hours.
			if resp2.StatusCode == http.StatusTooManyRequests && uploadgQuotaBody(b) {
				return errUploadgQuotaExhausted
			}
			blocked := uploadgIsCFChallenge(resp2.StatusCode, resp2.Header, b) ||
				resp2.StatusCode == http.StatusForbidden || resp2.StatusCode == http.StatusTooManyRequests ||
				resp2.StatusCode == http.StatusServiceUnavailable || ctHTML
			if blocked && !proxyTried {
				proxy, perr := uploadgGetProxy(ctx, "https://uploadg.com/")
				if perr == nil && proxy != "" {
					if pu, uerr := url.Parse(proxy); uerr == nil {
						dlClient.Transport = &http.Transport{
							Proxy:       http.ProxyURL(pu),
							DialContext: uploader.DohDialContext,
						}
						proxyURL, proxyTried = proxy, true
						logf("processing: uploadg download blocked (HTTP %d) — retrying through a harvested proxy", resp2.StatusCode)
						continue
					}
				}
				logf("processing: uploadg download blocked (HTTP %d) and no proxy route is available", resp2.StatusCode)
			}
			if proxyURL != "" {
				uploadgReportProxy(ctx, proxyURL, "https://uploadg.com/", false, 0)
			}
			return fmt.Errorf("uploadg download HTTP %d: %s", resp2.StatusCode, snippet(b))
		}
		if proxyURL != "" {
			uploadgReportProxy(ctx, proxyURL, "https://uploadg.com/", true, int(time.Since(reqStart).Milliseconds()))
		}
		// Resolve the expected total from Content-Range (206) or Content-Length (200).
		if resp2.StatusCode == 206 {
			if cr := resp2.Header.Get("Content-Range"); cr != "" {
				// bytes start-end/total
				var rs, re, rt int64
				if _, perr := fmt.Sscanf(cr, "bytes %d-%d/%d", &rs, &re, &rt); perr == nil && rt > 0 {
					if rs != written {
						resp2.Body.Close()
						return fmt.Errorf("uploadg range mismatch: server started at %d, wrote %d", rs, written)
					}
					total = rt
				}
			}
		} else if total < 0 {
			if cl := resp2.Header.Get("Content-Length"); cl != "" {
				if n, perr := strconv.ParseInt(cl, 10, 64); perr == nil && n > 0 {
					total = written + n
				}
			}
		}
		if resp2.StatusCode == 200 && written > 0 {
			// Server ignored Range: restart the body from zero.
			if _, serr := f.Seek(0, io.SeekStart); serr != nil {
				resp2.Body.Close()
				return serr
			}
			if terr := f.Truncate(0); terr != nil {
				resp2.Body.Close()
				return terr
			}
			written = 0
			total = -1
			if cl := resp2.Header.Get("Content-Length"); cl != "" {
				if n, perr := strconv.ParseInt(cl, 10, 64); perr == nil && n > 0 {
					total = n
				}
			}
		}
		pr := &progressReader{r: resp2.Body, total: total, label: "Uploadg", logf: logf, last: time.Now(), start: time.Now()}
		pr.done = written
		n, copyErr := io.Copy(f, pr)
		resp2.Body.Close()
		written += n
		if copyErr != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			return fmt.Errorf("uploadg download stream: %w", copyErr)
		}
		if total > 0 {
			if written >= total {
				break
			}
			if n == 0 {
				return fmt.Errorf("uploadg download stalled at %d/%d bytes", written, total)
			}
			continue // request the remaining bytes with Range
		}
		// No length metadata at all: a single 200 body is the best we can do.
		if resp2.StatusCode == 200 {
			break
		}
		return fmt.Errorf("uploadg download: 206 response without a total size")
	}
	if total > 0 && written != total {
		return fmt.Errorf("uploadg download incomplete: wrote %d of %d bytes", written, total)
	}
	return f.Close()
}

// ── SibSoft master downloads (FreeDL) ──────────────────────────────────────
//
// FreeDL (freedl.ink) is a SibSoft XFileSharing site. Free downloads work
// through a form: GET the share page → POST
// op=download2 + id + rand → either a direct media response or a second
// page that requires a wait + reCAPTCHA. When the site asks for reCAPTCHA
// the downloader returns a clear permanent error so the caller skips to the
// next master host instead of hanging.

var (
	sibsoftInputRe  = regexp.MustCompile(`(?is)<input[^>]*name=["']([^"']+)["'][^>]*value=["']([^"']*)["']`)
	sibsoftInputRe2 = regexp.MustCompile(`(?is)<input[^>]*value=["']([^"']*)["'][^>]*name=["']([^"']+)["']`)
	sibsoftDirectRe = regexp.MustCompile(`(?i)href=["'](https?://[^"']+\.(?:mp4|mkv|webm|mov|avi)(?:\?[^"']*)?|https?://[^"']*dl[^"']*cgi[^"']*)["']`)
)

func sibsoftParseInputs(html []byte) map[string]string {
	vals := map[string]string{}
	for _, m := range sibsoftInputRe.FindAllSubmatch(html, -1) {
		vals[string(m[1])] = string(m[2])
	}
	for _, m := range sibsoftInputRe2.FindAllSubmatch(html, -1) {
		if _, ok := vals[string(m[2])]; !ok {
			vals[string(m[2])] = string(m[1])
		}
	}
	return vals
}

// downloadFreeDL pulls a master copy from freedl.ink via the shared SibSoft
// flow (10 GB per-file cap; retired from the active master tier 2026-12-16).
func downloadFreeDL(ctx context.Context, pageURL, dest string, logf func(string, ...any)) error {
	return downloadSibSoft(ctx, "https://freedl.ink/", pageURL, dest, "FreeDL", logf)
}

// downloadSibSoft is the shared SibSoft XFileSharing free-download flow used
// by the FreeDL master host. siteBase is only used for the initial Referer;
// pageURL is the file page (host/<code>.html). The client dials through DoH
// for networks whose local DNS blackholes this host family.
func downloadSibSoft(ctx context.Context, siteBase, pageURL, dest, label string, logf func(string, ...any)) error {
	pageURL = strings.TrimSpace(pageURL)
	if !strings.HasPrefix(pageURL, "http") {
		return fmt.Errorf("%s: unrecognized link %s", strings.ToLower(label), pageURL)
	}
	jar, _ := cookiejar.New(nil)
	client := &http.Client{
		Jar:     jar,
		Timeout: 60 * time.Second,
		Transport: &http.Transport{
			DialContext: uploader.DohDialContext,
		},
	}
	ua := map[string]string{
		"User-Agent": browserUA,
		"Accept":     "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
		"Referer":    siteBase,
	}
	resp, html, err := func() (*http.Response, []byte, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, pageURL, nil)
		if err != nil {
			return nil, nil, err
		}
		for k, v := range ua {
			req.Header.Set(k, v)
		}
		resp, err := client.Do(req)
		if err != nil {
			return nil, nil, err
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
		return resp, b, nil
	}()
	if err != nil {
		return fmt.Errorf("%s page: %w", strings.ToLower(label), err)
	}
	if resp.StatusCode != 200 {
		return fmt.Errorf("%s page HTTP %d", strings.ToLower(label), resp.StatusCode)
	}
	// Hosts redirect their file pages to mirror domains (freedl.ink →
	// frdl.hk). The download form lives on the FINAL url, so POST there.
	pageURL = resp.Request.URL.String()
	vals := sibsoftParseInputs(html)
	if vals["id"] == "" {
		return fmt.Errorf("%s page has no download form", strings.ToLower(label))
	}
	if vals["rand"] == "" {
		// FreeDL fills rand/hash via JS after its createAds ad-gate call —
		// an anti-bot design a plain HTTP client cannot pass.
		return fmt.Errorf("%s download form is JS-populated (anti-bot gate) — not machine-downloadable", label)
	}
	form := url.Values{}
	form.Set("op", "download2")
	form.Set("id", vals["id"])
	form.Set("rand", vals["rand"])
	form.Set("referer", pageURL)
	form.Set("method_free", "")
	form.Set("method_premium", "")
	form.Set("adblock_detected", "0")

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, pageURL, strings.NewReader(form.Encode()))
	if err != nil {
		return err
	}
	for k, v := range ua {
		req.Header.Set(k, v)
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Referer", pageURL)
	dlClient := &http.Client{
		Jar:     jar,
		Timeout: 0,
		Transport: &http.Transport{
			DialContext: uploader.DohDialContext,
		},
	}
	dresp, err := dlClient.Do(req)
	if err != nil {
		return fmt.Errorf("%s post: %w", strings.ToLower(label), err)
	}
	defer dresp.Body.Close()
	ct := strings.ToLower(dresp.Header.Get("Content-Type"))
	cd := strings.ToLower(dresp.Header.Get("Content-Disposition"))
	if dresp.StatusCode == 200 && (strings.Contains(cd, "attachment") || strings.HasPrefix(ct, "video/") || strings.Contains(ct, "octet-stream")) {
		if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
			return err
		}
		if err := writeStreamToFile(dresp.Body, dest); err != nil {
			return fmt.Errorf("%s stream: %w", strings.ToLower(label), err)
		}
		logf("processing: %s download complete (%s)", label, ct)
		return nil
	}
	if dresp.StatusCode != 200 {
		b, _ := io.ReadAll(io.LimitReader(dresp.Body, 4096))
		return fmt.Errorf("%s download HTTP %d: %s", strings.ToLower(label), dresp.StatusCode, snippet(b))
	}
	body, _ := io.ReadAll(io.LimitReader(dresp.Body, 2<<20))
	lower := strings.ToLower(string(body))
	if strings.Contains(lower, "g-recaptcha") || strings.Contains(lower, "wrong captcha") ||
		strings.Contains(lower, "recaptcha") || strings.Contains(lower, "hcaptcha") {
		return fmt.Errorf("%s requires reCAPTCHA for free downloads — not machine-downloadable (use the Uploadg master)", label)
	}
	if m := sibsoftDirectRe.FindSubmatch(body); len(m) >= 2 {
		direct := strings.ReplaceAll(string(m[1]), "&amp;", "&")
		logf("processing: %s direct link found, downloading", label)
		return resumableStream(ctx, &http.Client{Jar: jar, Timeout: 0}, direct, dest, map[string]string{
			"User-Agent": browserUA,
			"Referer":    pageURL,
		}, logf, label)
	}
	return fmt.Errorf("%s: download page did not yield a file or direct link", strings.ToLower(label))
}

// streamToFile downloads url into dest with optional extra headers.
func streamToFile(ctx context.Context, rawURL, dest string, headers map[string]string) error {
	client := &http.Client{Timeout: 0}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return err
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 && resp.StatusCode != 206 {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return fmt.Errorf("download HTTP %d: %s", resp.StatusCode, snippet(b))
	}
	return writeStreamToFile(resp.Body, dest)
}

func writeStreamToFile(r io.Reader, dest string) error {
	if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
		return err
	}
	f, err := os.Create(dest)
	if err != nil {
		return err
	}
	if _, err := io.Copy(f, r); err != nil {
		f.Close()
		os.Remove(dest)
		return err
	}
	return f.Close()
}

func snippet(b []byte) string {
	s := strings.TrimSpace(string(b))
	if len(s) > 160 {
		s = s[:160]
	}
	return s
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}
