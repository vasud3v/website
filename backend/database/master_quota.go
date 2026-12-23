package database

import (
	"fmt"
	"net/url"
)

// Master upload quota ledger DTOs and RPC wrappers.
//
// The SQL functions live in infra/supabase/migrations-app/023-master-quota-multicopy.sql.
// They serialize reservations per provider with an advisory transaction lock,
// so every recorder node shares the same per-account daily budget.

type MasterQuotaReserveRequest struct {
	Provider            string   `json:"p_provider"`
	Accounts            []string `json:"p_accounts"`
	UploadCap           int      `json:"p_upload_cap"`
	ProviderLimit       int      `json:"p_provider_limit"`
	SafetyReserve       int      `json:"p_safety_reserve"`
	FileHash            string   `json:"p_file_hash"`
	Filename            string   `json:"p_filename"`
	Bytes               int64    `json:"p_bytes"`
	TrafficLimitBytes   int64    `json:"p_traffic_limit_bytes"`
	WindowDays          int      `json:"p_window_days"`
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
	if err := c.rpcN("reserve_master_upload", req, &rows, 2); err != nil {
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
	if err := c.rpcN("commit_master_upload", params, &ok, 2); err != nil {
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
	}, &ok, 2); err != nil {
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
	var rows []MasterJournalEntry
	if err := c.get(path, &rows); err != nil {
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
	var rows []MasterJournalEntry
	if err := c.get(path, &rows); err != nil {
		return nil, fmt.Errorf("master journal entries by hash: %w", err)
	}
	return filterMasterJournalEntries(rows), nil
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
