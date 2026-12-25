package uploader

import (
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

// YukisboxHost is the journal host name for a recording archived on Yukisbox.
//
// Yukisbox is a free anonymous file host with a 2 GB per-file ceiling, lifetime
// retention and a 30 req/min API. It is deliberately the LAST master-archive
// fallback and is skipped for recordings above its cap (masterFileSizeCaps in
// masters.go). Its page URL serves the uploaded bytes directly with HTTP
// Range support (verified live: 206 + Content-Range).
const YukisboxHost = "Yukisbox"

const (
	// Yukisbox's published maximum upload size is 2 GB (2,048 MB), but its API
	// sits behind Cloudflare whose free/pro proxy rejects request bodies over
	// 100 MB with HTTP 413 "Payload Too Large". Starting at 95 MB avoids a
	// guaranteed wasted upload on every process restart; set
	// YUKISBOX_MAX_FILE_BYTES to raise or lower it.
	yukisboxMaxFileSize     int64 = 2 * 1024 * 1024 * 1024
	yukisboxDefaultProxyCap int64 = 95 << 20

	yukisboxUploadTimeout = 180 * time.Minute
)

// yukisboxObservedCap records the largest upload the host has NOT rejected
// with Cloudflare 413 in this process. The published API ceiling is 2 GB, but
// the Cloudflare proxy in front of it rejects larger multipart bodies with 413
// (observed live). Once a 413 is seen for a file of size N, every future file
// >= N is skipped per-file instead of wasting a full upload attempt.
var yukisboxObservedCap atomic.Int64

// yukisboxEffectiveMax returns the per-file ceiling currently in force.
func yukisboxEffectiveMax() int64 {
	lim := yukisboxDefaultProxyCap
	if raw := strings.TrimSpace(os.Getenv("YUKISBOX_MAX_FILE_BYTES")); raw != "" {
		if v, err := strconv.ParseInt(raw, 10, 64); err == nil && v > 0 {
			lim = v
		}
	}
	if lim > yukisboxMaxFileSize {
		lim = yukisboxMaxFileSize
	}
	if c := yukisboxObservedCap.Load(); c > 0 && c < lim {
		lim = c
	}
	return lim
}

// yukisboxBase is a var so unit tests can point it at an httptest server.
var yukisboxBase = "https://yukiapi.site"

// YukisboxUploader uploads a file through the free Yukisbox API and returns
// its share URL (https://yukiapi.site/file/<uid>) which also serves the bytes
// directly with Range support.
type YukisboxUploader struct {
	client *http.Client
}

func NewYukisboxUploader() *YukisboxUploader {
	return &YukisboxUploader{
		client: &http.Client{
			Timeout: yukisboxUploadTimeout,
			Transport: &http.Transport{
				MaxIdleConns:          16,
				MaxIdleConnsPerHost:   8,
				IdleConnTimeout:       90 * time.Second,
				DisableCompression:    true,
				TLSHandshakeTimeout:   30 * time.Second,
				ResponseHeaderTimeout: 120 * time.Second,
				DialContext:           (&net.Dialer{Timeout: 30 * time.Second}).DialContext,
			},
		},
	}
}

// Configured reports whether the host is enabled. Yukisbox needs no API key
// for anonymous uploads; YUKISBOX_USERHASH is optional and only needed if we
// want to delete transfer copies after fan-out.
func (u *YukisboxUploader) Configured() bool {
	return strings.TrimSpace(os.Getenv("YUKISBOX_DISABLED")) != "1" && !isGloballyDisabled(YukisboxHost)
}

// MaxFileSize returns the free per-file ceiling.
func (u *YukisboxUploader) MaxFileSize() int64 { return yukisboxMaxFileSize }

// Userhash returns the optional fleet-wide Yukisbox account hash.
func (u *YukisboxUploader) Userhash() string {
	return strings.TrimSpace(os.Getenv("YUKISBOX_USERHASH"))
}

func yukisboxBaseURL() string {
	return strings.TrimRight(strings.TrimSpace(yukisboxBase), "/")
}

type yukisboxUploadResponse struct {
	Success  bool   `json:"success"`
	URL      string `json:"url"`
	UID      string `json:"uid"`
	Filename string `json:"filename"`
	Error    string `json:"error"`
	Code     string `json:"code"`
	Message  string `json:"message"`
}

// Upload uploads filePath and returns its Yukisbox share URL.
func (u *YukisboxUploader) Upload(filePath string) (string, error) {
	return u.UploadWithProgress(filePath, nil)
}

// UploadWithProgress uploads filePath in one multipart request (Yukisbox's
// API takes the whole file, max 2 GB), then verifies the returned link with a
// cheap Range probe before reporting success.
func (u *YukisboxUploader) UploadWithProgress(filePath string, progress ProgressFunc) (link string, err error) {
	if !u.Configured() {
		return "", fmt.Errorf("yukisbox: disabled")
	}
	fi, err := os.Stat(filePath)
	if err != nil {
		return "", fmt.Errorf("yukisbox: stat file: %w", err)
	}
	size := fi.Size()
	if size <= 0 {
		return "", fmt.Errorf("yukisbox: empty file cannot be uploaded")
	}
	if lim := yukisboxEffectiveMax(); size > lim {
		return "", fmt.Errorf("yukisbox: file is %d bytes, above the %d MB free per-file cap — skipped (per-file, not a host failure)", size, lim/(1024*1024))
	}
	if perr := checkProbationHost(YukisboxHost); perr != nil {
		return "", perr
	}
	release, ok := acquireHostSem(YukisboxHost)
	if !ok {
		return "", fmt.Errorf("yukisbox: upload slot busy — host saturated, skipped this attempt (deadline exceeded)")
	}
	defer release()
	defer func() {
		if err != nil {
			// A 413 (file too large for the proxy) is a per-file constraint,
			// not a host outage: never let it feed the probation failure streak.
			if !IsPerFileSkipError(err) {
				recordProbationFailure(YukisboxHost, err)
			}
		} else if link != "" {
			recordProbationSuccess(YukisboxHost)
		}
	}()

	fields := map[string]string{}
	if uh := u.Userhash(); uh != "" {
		fields["userhash"] = uh
	}
	body, contentLength, contentType, closer, err := multipartStreamWithProgress(fields, "file", filePath, YukisboxHost, progress)
	if err != nil {
		return "", fmt.Errorf("yukisbox: build upload: %w", err)
	}
	if closer != nil {
		defer closer.Close()
	}
	req, err := http.NewRequest(http.MethodPost, yukisboxBaseURL()+"/upload", body)
	if err != nil {
		return "", fmt.Errorf("yukisbox: request: %w", err)
	}
	req.ContentLength = contentLength
	req.Header.Set("User-Agent", defaultUserAgent)
	req.Header.Set("Content-Type", contentType)
	req.Header.Set("Accept", "application/json")
	resp, err := u.client.Do(req)
	if err != nil {
		return "", fmt.Errorf("yukisbox: upload: %w", err)
	}
	respBody, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	resp.Body.Close()
	if resp.StatusCode == http.StatusRequestEntityTooLarge {
		if size > 0 {
			// Remember the rejection threshold so later files are skipped
			// before spending a full upload attempt on a guaranteed 413.
			if prev := yukisboxObservedCap.Load(); prev == 0 || size-1 < prev {
				yukisboxObservedCap.Store(size - 1)
			}
		}
		return "", fmt.Errorf("yukisbox: upload HTTP 413: file exceeds Cloudflare upload limit — skipped: %s", snippet(respBody))
	}
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("yukisbox: upload HTTP %d: %s", resp.StatusCode, snippet(respBody))
	}
	var out yukisboxUploadResponse
	if jerr := json.Unmarshal(respBody, &out); jerr != nil {
		return "", fmt.Errorf("yukisbox: decode response: %v (%s)", jerr, snippet(respBody))
	}
	if !out.Success || strings.TrimSpace(out.URL) == "" {
		msg := strings.TrimSpace(out.Message)
		if msg == "" {
			msg = strings.TrimSpace(out.Error)
		}
		if msg == "" {
			msg = snippet(respBody)
		}
		return "", fmt.Errorf("yukisbox: upload rejected: %s", msg)
	}
	link = strings.TrimSpace(out.URL)
	if strings.HasPrefix(link, "/") {
		link = yukisboxBaseURL() + link
	}
	if verr := verifyMasterUploadLink(YukisboxHost, link, size); verr != nil {
		return "", fmt.Errorf("yukisbox: post-upload verify failed: %w", verr)
	}
	if progress != nil {
		progress(YukisboxHost, size, size)
	}
	return link, nil
}

// YukisboxUIDFromURL extracts the file uid from a Yukisbox share URL
// (https://yukiapi.site/file/<uid>, /v1/file/<uid>, or /raw/<uid>).
func YukisboxUIDFromURL(link string) string {
	u, err := url.Parse(strings.TrimSpace(link))
	if err != nil || u.Host == "" {
		return ""
	}
	host := strings.ToLower(u.Hostname())
	baseHost := ""
	if bu, berr := url.Parse(yukisboxBaseURL()); berr == nil {
		baseHost = strings.ToLower(bu.Hostname())
	}
	if host != baseHost && host != "yukiapi.site" && host != "yukisbox.com" &&
		!strings.HasSuffix(host, ".yukiapi.site") && !strings.HasSuffix(host, ".yukisbox.com") {
		return ""
	}
	parts := strings.Split(strings.Trim(u.Path, "/"), "/")
	if len(parts) < 2 {
		return ""
	}
	// /file/<uid> or /v1/file/<uid> or /raw/<uid>
	id := parts[len(parts)-1]
	if id == "" {
		return ""
	}
	for _, r := range id {
		if (r < 'a' || r > 'z') && (r < 'A' || r > 'Z') && (r < '0' || r > '9') && r != '-' && r != '_' {
			return ""
		}
	}
	return id
}

// DeleteLink deletes a file from the configured Yukisbox account. Yukisbox
// requires the account's userhash to delete; anonymous uploads (no
// YUKISBOX_USERHASH configured) cannot be deleted, so callers keep the copy.
func (u *YukisboxUploader) DeleteLink(link string) error {
	uid := YukisboxUIDFromURL(link)
	if uid == "" {
		return fmt.Errorf("yukisbox: unrecognized link: %s", link)
	}
	userhash := u.Userhash()
	if userhash == "" {
		return fmt.Errorf("yukisbox: no YUKISBOX_USERHASH configured — anonymous upload cannot be deleted")
	}
	endpoint := yukisboxBaseURL() + "/api/file/" + url.PathEscape(uid) + "?userhash=" + url.QueryEscape(userhash)
	req, err := http.NewRequest(http.MethodDelete, endpoint, nil)
	if err != nil {
		return fmt.Errorf("yukisbox delete: %w", err)
	}
	req.Header.Set("User-Agent", defaultUserAgent)
	req.Header.Set("Accept", "application/json")
	resp, err := u.client.Do(req)
	if err != nil {
		return fmt.Errorf("yukisbox delete: %w", err)
	}
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 16<<10))
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("yukisbox delete HTTP %d: %s", resp.StatusCode, snippet(body))
	}
	var out struct {
		Success bool   `json:"success"`
		Message string `json:"message"`
		Error   string `json:"error"`
	}
	if json.Unmarshal(body, &out) == nil && out.Success == false && (out.Error != "" || out.Message != "") {
		return fmt.Errorf("yukisbox delete rejected: %s", snippet(body))
	}
	return nil
}
