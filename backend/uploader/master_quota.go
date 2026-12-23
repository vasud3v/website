package uploader

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/teacat/chaturbate-dvr/database"
	"github.com/teacat/chaturbate-dvr/server"
)

const (
	MasterQuotaProviderUploadg = "uploadg"
	MasterQuotaProviderGoFile  = "gofile"
)

// MasterAccountKey returns the non-secret stable fingerprint stored in the
// journal and quota ledger. Raw tokens never leave the process.
func MasterAccountKey(provider, token string) string {
	sum := sha256.Sum256([]byte(strings.TrimSpace(provider) + ":" + strings.TrimSpace(token)))
	return hex.EncodeToString(sum[:8])
}

// masterQuotaLease is an atomic reservation on one provider account. A nil
// lease means quota enforcement is unavailable/disabled and the uploader should
// use its legacy local rotation path.
type masterQuotaLease struct {
	ReservationID string
	Provider      string
	AccountKey    string
	Token         string
	FileHash      string
	Filename      string
	Bytes         int64
}

func (l *masterQuotaLease) commit(link string) error {
	if l == nil || l.ReservationID == "" {
		return nil
	}
	client := server.GetDBClient()
	if client == nil {
		return fmt.Errorf("quota commit: Supabase not configured")
	}
	return client.CommitMasterUpload(l.ReservationID, l.FileHash, l.Filename, link, l.Bytes)
}

func (l *masterQuotaLease) release() {
	if l == nil || l.ReservationID == "" {
		return
	}
	client := server.GetDBClient()
	if client == nil {
		return
	}
	if err := client.ReleaseMasterUpload(l.ReservationID); err != nil {
		fmt.Printf("warn: release master quota reservation %s: %v\n", l.ReservationID, err)
	}
}

type masterQuotaExhaustedError struct {
	Provider string
	Accounts int
	Cap      int
}

func (e *masterQuotaExhaustedError) Error() string {
	name := e.Provider
	if name == "uploadg" {
		name = "Uploadg"
	} else if name == "gofile" {
		name = "GoFileMaster"
	}
	if e.Cap > 0 {
		return fmt.Sprintf("%s daily upload budget exhausted — all %d configured accounts at cap %d/day", name, e.Accounts, e.Cap)
	}
	return fmt.Sprintf("%s daily upload budget exhausted — all %d configured accounts at cap", name, e.Accounts)
}

func masterQuotaDisabled() bool {
	v := strings.ToLower(strings.TrimSpace(os.Getenv("MASTER_QUOTA_DISABLED")))
	return v == "1" || v == "true" || v == "yes"
}

func envIntDefault(key string, def int) int {
	raw := strings.TrimSpace(os.Getenv(key))
	if raw == "" {
		return def
	}
	n, err := strconv.Atoi(raw)
	if err != nil || n < 0 {
		return def
	}
	return n
}

func envInt64Default(key string, def int64) int64 {
	raw := strings.TrimSpace(os.Getenv(key))
	if raw == "" {
		return def
	}
	n, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || n < 0 {
		return def
	}
	return n
}

type masterQuotaPolicy struct {
	Provider          string
	UploadCap         int
	ProviderLimit     int
	SafetyReserve     int
	TrafficLimitBytes int64
	WindowDays        int
}

// uploadgQuotaPolicy reads the per-account daily budget. Defaults assume the
// observed ~50 downloads/account/day limit with 10 reserved for retries/backlog
// -> 40 uploads/account/day. Override via env after calibrating the provider.
func uploadgQuotaPolicy() masterQuotaPolicy {
	return masterQuotaPolicy{
		Provider:      MasterQuotaProviderUploadg,
		UploadCap:     envIntDefault("UPLOADG_DAILY_UPLOAD_CAP", 40),
		ProviderLimit: envIntDefault("UPLOADG_DAILY_DOWNLOAD_LIMIT", 50),
		SafetyReserve: envIntDefault("UPLOADG_DAILY_DOWNLOAD_SAFETY", 10),
	}
}

// gofileQuotaPolicy tracks per-account upload count + bytes. Traffic limit is
// opt-in until the free 100 GB/30-day cap is verified live; bytes are still
// accumulated by the ledger so enabling it later needs no schema change.
func gofileQuotaPolicy() masterQuotaPolicy {
	return masterQuotaPolicy{
		Provider:          MasterQuotaProviderGoFile,
		UploadCap:         envIntDefault("GOFILE_DAILY_UPLOAD_CAP", 40),
		ProviderLimit:     envIntDefault("GOFILE_DAILY_DOWNLOAD_LIMIT", 50),
		SafetyReserve:     envIntDefault("GOFILE_DAILY_DOWNLOAD_SAFETY", 10),
		TrafficLimitBytes: envInt64Default("GOFILE_TRAFFIC_LIMIT_BYTES", 0),
		WindowDays:        envIntDefault("GOFILE_TRAFFIC_WINDOW_DAYS", 30),
	}
}

// reserveMasterUploadAtomically asks the fleet-wide ledger for one upload slot
// on any of tokens and returns a lease pinned to the selected account.
func reserveMasterUploadAtomically(provider string, tokens []string, policy masterQuotaPolicy, filePath string) (*masterQuotaLease, error) {
	if len(tokens) == 0 || masterQuotaDisabled() {
		return nil, nil
	}
	client := server.GetDBClient()
	if client == nil {
		// Unit tests / local runs without Supabase keep the legacy local
		// rotation path. Production always has the DB client configured.
		return nil, nil
	}
	fi, err := os.Stat(filePath)
	if err != nil {
		return nil, fmt.Errorf("quota stat file: %w", err)
	}
	accounts := make([]string, 0, len(tokens))
	tokenByKey := make(map[string]string, len(tokens))
	for _, tok := range tokens {
		key := MasterAccountKey(provider, tok)
		if _, exists := tokenByKey[key]; exists {
			continue
		}
		tokenByKey[key] = tok
		accounts = append(accounts, key)
	}
	if len(accounts) == 0 {
		return nil, nil
	}
	res, err := client.ReserveMasterUpload(database.MasterQuotaReserveRequest{
		Provider:          provider,
		Accounts:          accounts,
		UploadCap:         policy.UploadCap,
		ProviderLimit:     policy.ProviderLimit,
		SafetyReserve:     policy.SafetyReserve,
		Filename:          filepath.Base(filePath),
		Bytes:             fi.Size(),
		TrafficLimitBytes: policy.TrafficLimitBytes,
		WindowDays:        policy.WindowDays,
	})
	if err != nil {
		if quotaRPCUnavailable(err) {
			fmt.Printf("warn: %s quota RPC unavailable (%v) — falling back to local rotation until migration 023 is applied\n", provider, err)
			return nil, nil
		}
		return nil, fmt.Errorf("%s quota ledger unavailable: %w", provider, err)
	}
	if res == nil || res.AccountKey == "" || res.ReservationID == "" {
		return nil, &masterQuotaExhaustedError{Provider: provider, Accounts: len(accounts), Cap: policy.UploadCap}
	}
	token, ok := tokenByKey[res.AccountKey]
	if !ok {
		_ = client.ReleaseMasterUpload(res.ReservationID)
		return nil, fmt.Errorf("%s quota ledger returned unknown account %s", provider, res.AccountKey)
	}
	return &masterQuotaLease{
		ReservationID: res.ReservationID,
		Provider:      provider,
		AccountKey:    res.AccountKey,
		Token:         token,
		Filename:      filepath.Base(filePath),
		Bytes:         fi.Size(),
	}, nil
}

// tokensExcluding returns tokens whose fingerprints are not in excluded.
func tokensExcluding(provider string, tokens []string, excluded map[string]bool) []string {
	if len(excluded) == 0 {
		return tokens
	}
	out := make([]string, 0, len(tokens))
	for _, tok := range tokens {
		key := MasterAccountKey(provider, tok)
		if excluded[key] {
			continue
		}
		out = append(out, tok)
	}
	return out
}

// quotaRPCUnavailable recognizes a missing PostgREST function/schema (e.g. a
// database restored without migration 023) so uploaders can fall back instead
// of disabling Uploadg/GoFile entirely.
func quotaRPCUnavailable(err error) bool {
	if err == nil {
		return false
	}
	m := strings.ToLower(err.Error())
	for _, needle := range []string{
		"pgrst202", "could not find the function", "schema cache",
		"does not exist", "function public.reserve_master_upload",
	} {
		if strings.Contains(m, needle) {
			return true
		}
	}
	return false
}
