package database

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestMasterQuotaRPCClient(t *testing.T) {
	var calls []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls = append(calls, r.URL.Path)
		body, _ := io.ReadAll(r.Body)
		switch r.URL.Path {
		case "/rest/v1/rpc/reserve_master_upload":
			var req map[string]any
			_ = json.Unmarshal(body, &req)
			if req["p_provider"] != "uploadg" || req["p_upload_cap"] != float64(40) {
				t.Errorf("reserve payload = %v", req)
			}
			_, _ = w.Write([]byte(`[{"reservation_id":"res-1","reserved_account_key":"acctA","quota_day":"2026-12-23"}]`))
		case "/rest/v1/rpc/commit_master_upload", "/rest/v1/rpc/release_master_upload", "/rest/v1/rpc/record_master_download":
			_, _ = w.Write([]byte(`true`))
		case "/rest/v1/upload_journal":
			if !strings.Contains(r.URL.RawQuery, "select=host,link,account_key,created_at") {
				t.Errorf("journal query missing account_key: %s", r.URL.RawQuery)
			}
			_, _ = w.Write([]byte(`[
				{"host":"Uploadg","link":"https://uploadg.com/drive/s/a","account_key":"acctA","created_at":"2026-12-23T00:00:00Z"},
				{"host":"AnonDrop","link":"https://anondrop.net/x","account_key":"","created_at":"2026-12-23T00:00:00Z"},
				{"host":"Vidara","link":"https://vidara.so/e/x","account_key":"","created_at":"2026-12-23T00:00:00Z"},
				{"host":"Uploadg","link":"https://uploadg.com/drive/s/dup","account_key":"","created_at":"2026-12-22T00:00:00Z"}
			]`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	c := NewClient(srv.URL, "test-key")

	res, err := c.ReserveMasterUpload(MasterQuotaReserveRequest{
		Provider: "uploadg", Accounts: []string{"acctA"},
		UploadCap: 40, ProviderLimit: 50, SafetyReserve: 10,
		Filename: "clip.mp4", Bytes: 123,
	})
	if err != nil {
		t.Fatalf("ReserveMasterUpload: %v", err)
	}
	if res == nil || res.ReservationID != "res-1" || res.AccountKey != "acctA" || res.QuotaDay != "2026-12-23" {
		t.Fatalf("reservation = %+v", res)
	}
	if err := c.CommitMasterUpload("res-1", "fh", "clip.mp4", "https://link", 123); err != nil {
		t.Fatalf("CommitMasterUpload: %v", err)
	}
	if err := c.ReleaseMasterUpload("res-1"); err != nil {
		t.Fatalf("ReleaseMasterUpload: %v", err)
	}
	if err := c.RecordMasterDownload("fh", "uploadg", "Uploadg", "acctA", 123); err != nil {
		t.Fatalf("RecordMasterDownload: %v", err)
	}
	entries, err := c.GetMasterJournalEntries("clip.mp4")
	if err != nil {
		t.Fatalf("GetMasterJournalEntries: %v", err)
	}
	if len(entries) != 2 {
		t.Fatalf("entries = %+v, want Uploadg + AnonDrop only", entries)
	}
	if entries[0].Host != "Uploadg" || entries[0].AccountKey != "acctA" {
		t.Fatalf("Uploadg entry = %+v", entries[0])
	}
	if len(calls) < 5 {
		t.Fatalf("expected 5 RPC/table calls, got %v", calls)
	}
}
