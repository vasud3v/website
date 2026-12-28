package uploader

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const buzzheavierUploadBase = "https://w.buzzheavier.com/"

// BuzzheavierUploader uploads files anonymously via PUT https://w.buzzheavier.com/{name}.
type BuzzheavierUploader struct {
	Client  *http.Client
	BaseURL string
}

// NewBuzzheavierUploader returns a configured anonymous Buzzheavier uploader.
func NewBuzzheavierUploader() *BuzzheavierUploader {
	return &BuzzheavierUploader{
		Client:  &http.Client{Timeout: 60 * time.Second},
		BaseURL: buzzheavierUploadBase,
	}
}

type buzzheavierResp struct {
	Code int `json:"code"`
	Data struct {
		ID string `json:"id"`
	} `json:"data"`
}

// Upload sends filePath to Buzzheavier and returns the public file page URL.
func (u *BuzzheavierUploader) Upload(filePath string) (string, error) {
	f, err := os.Open(filePath)
	if err != nil {
		return "", err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return "", err
	}
	base := strings.TrimRight(u.BaseURL, "/")
	if base == "" {
		base = strings.TrimRight(buzzheavierUploadBase, "/")
	}
	endpoint := base + "/" + url.PathEscape(filepath.Base(filePath))
	req, err := http.NewRequest(http.MethodPut, endpoint, f)
	if err != nil {
		return "", err
	}
	req.ContentLength = st.Size()
	req.Header.Set("User-Agent", "Mozilla/5.0")

	client := u.Client
	if client == nil {
		client = &http.Client{Timeout: 60 * time.Second}
	}
	resp, err := client.Do(req)
	if err != nil {
		return "", fmt.Errorf("buzzheavier upload: %w", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", fmt.Errorf("buzzheavier upload HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	var parsed buzzheavierResp
	if err := json.Unmarshal(body, &parsed); err != nil {
		return "", fmt.Errorf("buzzheavier parse: %w", err)
	}
	id := strings.TrimSpace(parsed.Data.ID)
	if id == "" {
		return "", fmt.Errorf("buzzheavier upload: missing file id")
	}
	return "https://buzzheavier.com/" + id, nil
}
