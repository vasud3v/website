package database

import (
	"fmt"
	"net/url"
	"strings"
)

// Master upload quota ledger DTOs and RPC wrappers.
//
// The SQL functions live in infra/supabase/migrations-app/023-master-quota-multicopy.sql.
// They serialize reservations per provider with an advisory transaction lock,
// so every recorder node shares the same per-account daily budget.

type MasterQuotaReserveRequest struct {
	Provider          string   `json:"p_provider"`
	Accounts          []string `json:"p_accounts"`
	UploadCap         int      `json:"p_upload_cap"`
	ProviderLimit     int      `json:"p_provider_limit"`
	SafetyReserve     int      `json:"p_safety_reserve"`
	FileHash          string   `json:"p_file_hash"`
	Filename          string   `json:"p_filename"`
	Bytes             int64    `json:"p_bytes"`
	TrafficLimitBytes int64    `json:"p_traffic_limit_bytes"`
	WindowDays        int      `json:"p_window_days"`
}

type MasterQuotaReservation struct {
	ReservationID string `json:"reservation_id"`
	AccountKey    string `json:"reserved_account_key"`
	QuotaDay      string `json:"quota_day"`
}

// ReserveMasterUpload atomically reserves one upload slot on an eligible
// account. It returns (nil, nil) when every account is at its quota cap.
func (c *Client) ReserveMasterUpload(req MasterQuotaReserveRequest) (*MasterQuotaReservation, error) {
	var rows []MasterQuotaReservation
	if err := c.rpcN("reserve_master_upload", req, &rows, writeMaxRetries); err != nil {
		return nil, fmt.Errorf("reserve master upload: %w", err)
	}
	if len(rows) == 0 {
		return nil, nil
	}
	return &rows[0], nil
}

func (c *Client) CommitMasterUpload(reservationID, fileHash, filename, link string, bytes int64) error {
	params := map[string]interface{}{
		"p_reservation_id": reservationID,
		"p_file_hash":      fileHash,
		"p_filename":       filename,
		"p_link":           link,
		"p_bytes":          bytes,
	}
	var ok bool
	if err := c.rpcN("commit_master_upload", params, &ok, writeMaxRetries); err != nil {
		return fmt.Errorf("commit master upload: %w", err)
	}
	if !ok {
		return fmt.Errorf("commit master upload: reservation %s was not open", reservationID)
	}
	return nil
}

func (c *Client) ReleaseMasterUpload(reservationID string) error {
	var ok bool
	if err := c.rpcN("release_master_upload", map[string]interface{}{
		"p_reservation_id": reservationID,
	}, &ok, writeMaxRetries); err != nil {
		return fmt.Errorf("release master upload: %w", err)
	}
	return nil
}

func (c *Client) RecordMasterDownload(fileHash, provider, journalHost, accountKey string, bytes int64) error {
	params := map[string]interface{}{
		"p_file_hash":    fileHash,
		"p_provider":     provider,
		"p_journal_host": journalHost,
		"p_account_key":  accountKey,
		"p_bytes":        bytes,
	}
	var ok bool
	if err := c.rpcN("record_master_download", params, &ok, 2); err != nil {
		return fmt.Errorf("record master download: %w", err)
	}
	return nil
}

// MarkMasterAccountExhausted records that a provider account hit its daily
// quota earlier than expected, so the uploader stops sending new files there
// for the rest of the UTC day and active reservations are released.
func (c *Client) MarkMasterAccountExhausted(provider, accountKey string) error {
	var ok bool
	if err := c.rpcN("mark_master_account_exhausted", map[string]interface{}{
		"p_provider":    provider,
		"p_account_key": accountKey,
	}, &ok, 2); err != nil {
		return fmt.Errorf("mark master account exhausted: %w", err)
	}
	return nil
}

// RecordProviderTraffic records bytes for shared provider accounts (e.g.
// GoFile playback uploads sharing the same account pool as GoFileMaster).
func (c *Client) RecordProviderTraffic(provider, accountKey string, bytes int64, upload bool) error {
	var ok bool
	if err := c.rpcN("record_provider_traffic", map[string]interface{}{
		"p_provider":    provider,
		"p_account_key": accountKey,
		"p_bytes":       bytes,
		"p_upload":      upload,
	}, &ok, 1); err != nil {
		return fmt.Errorf("record provider traffic: %w", err)
	}
	return nil
}

// ReconcileMasterOutstanding clears stale unread outstanding markers on
// master journal rows whose processing_queue job is already done.
func (c *Client) ReconcileMasterOutstanding() (int, error) {
	var n int
	if err := c.rpcN("reconcile_master_outstanding", struct{}{}, &n, 1); err != nil {
		return 0, fmt.Errorf("reconcile master outstanding: %w", err)
	}
	return n, nil
}

// MasterJournalEntry is a successful master-archive journal row including the
// owning account fingerprint when the upload used a multi-account host.
type MasterJournalEntry struct {
	Host       string `json:"host"`
	Link       string `json:"link"`
	AccountKey string `json:"account_key"`
	CreatedAt  string `json:"created_at"`
}

// GetMasterJournalEntries returns successful master-archive entries for a
// filename, preserving the account fingerprint needed for owner-direct download.
func (c *Client) GetMasterJournalEntries(filename string) ([]MasterJournalEntry, error) {
	path := fmt.Sprintf("/upload_journal?select=host,link,account_key,created_at&filename=eq.%s&status=eq.success&order=created_at.desc&limit=30",
		url.QueryEscape(filename))
	rows, err := c.getMasterJournalRows(path, fmt.Sprintf("/upload_journal?select=host,link,created_at&filename=eq.%s&status=eq.success&order=created_at.desc&limit=30", url.QueryEscape(filename)))
	if err != nil {
		return nil, fmt.Errorf("master journal entries: %w", err)
	}
	return filterMasterJournalEntries(rows), nil
}

func (c *Client) GetMasterJournalEntriesByHash(fileHash string) ([]MasterJournalEntry, error) {
	if fileHash == "" {
		return nil, nil
	}
	path := fmt.Sprintf("/upload_journal?select=host,link,account_key,created_at&file_hash=eq.%s&status=eq.success&order=created_at.desc&limit=30",
		url.QueryEscape(fileHash))
	fallback := fmt.Sprintf("/upload_journal?select=host,link,created_at&file_hash=eq.%s&status=eq.success&order=created_at.desc&limit=30", url.QueryEscape(fileHash))
	rows, err := c.getMasterJournalRows(path, fallback)
	if err != nil {
		return nil, fmt.Errorf("master journal entries by hash: %w", err)
	}
	return filterMasterJournalEntries(rows), nil
}

// getMasterJournalRows falls back to the pre-account_key select on databases
// restored without migration 023, so master links still load (without owner
// fingerprints) instead of failing every processing job.
func (c *Client) getMasterJournalRows(path, fallbackPath string) ([]MasterJournalEntry, error) {
	var rows []MasterJournalEntry
	if err := c.get(path, &rows); err == nil {
		return rows, nil
	} else if !strings.Contains(err.Error(), "account_key") && !strings.Contains(err.Error(), "42703") &&
		!strings.Contains(err.Error(), "PGRST204") && !strings.Contains(err.Error(), "column") {
		return nil, err
	}
	rows = nil
	if ferr := c.get(fallbackPath, &rows); ferr != nil {
		return nil, ferr
	}
	return rows, nil
}

func filterMasterJournalEntries(rows []MasterJournalEntry) []MasterJournalEntry {
	out := make([]MasterJournalEntry, 0, len(rows))
	seen := map[string]bool{}
	for _, r := range rows {
		if r.Link == "" || seen[r.Host] {
			continue
		}
		switch r.Host {
		case "Uploadg", "GoFileMaster", "MewPocket", "AnonDrop", "Yukisbox", "Origrid", "Hxfile", "FreeDL":
			seen[r.Host] = true
			out = append(out, r)
		}
	}
	return out
}
