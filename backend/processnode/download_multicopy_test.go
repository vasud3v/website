package processnode

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/teacat/chaturbate-dvr/uploader"
)

func TestMasterOrderCopiesPrefersQuotaFreeAndDefersUploadgOnOutage(t *testing.T) {
	uploadgQuotaUntil.Store(time.Now().Add(-time.Minute))
	defer uploadgQuotaUntil.Store(time.Now().Add(-time.Minute))
	copies := map[string]MasterCopy{
		"Uploadg":   {Host: "Uploadg", Link: "https://uploadg.com/drive/s/a"},
		"AnonDrop":  {Host: "AnonDrop", Link: "https://anondrop.net/a"},
		"MewPocket": {Host: "MewPocket", Link: "https://mew-pocket.example/files/a.mp4"},
	}
	order := masterOrderCopies(copies)
	if order[0] != "AnonDrop" {
		t.Fatalf("quota-free AnonDrop should be first, got %v", order)
	}
	posUploadg, posMew := -1, -1
	for i, h := range order {
		if h == "Uploadg" {
			posUploadg = i
		}
		if h == "MewPocket" {
			posMew = i
		}
	}
	if posUploadg < 0 || posMew < 0 || posUploadg > posMew {
		t.Fatalf("healthy Uploadg should precede MewPocket fallback: %v", order)
	}

	uploadgQuotaUntil.Store(time.Now().Add(time.Hour))
	order = masterOrderCopies(copies)
	posUploadg, posMew = -1, -1
	for i, h := range order {
		if h == "Uploadg" {
			posUploadg = i
		}
		if h == "MewPocket" {
			posMew = i
		}
	}
	if posUploadg < posMew {
		t.Fatalf("during Uploadg quota outage MewPocket should be tried before Uploadg: %v", order)
	}
}

func TestDownloadMasterCopiesFailsOverDeadCopy(t *testing.T) {
	payload := bytes.Repeat([]byte("multi-copy-master-"), 64)
	sum := sha256.Sum256(payload)
	wantHash := hex.EncodeToString(sum[:])

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/dead":
			http.Error(w, "gone", http.StatusNotFound)
		case "/file/uid123":
			_, _ = w.Write(payload)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	copies := map[string]MasterCopy{
		// AnonDrop is ordered first and fails with a dead page.
		"AnonDrop": {Host: "AnonDrop", Link: srv.URL + "/dead"},
		"Yukisbox": {Host: "Yukisbox", Link: srv.URL + "/file/uid123"},
	}
	dest := filepath.Join(t.TempDir(), "master.mp4")
	logf := func(string, ...any) {}
	got, err := DownloadMasterCopies(context.Background(), copies, dest, "clip.mp4", wantHash, logf)
	if err != nil {
		t.Fatalf("DownloadMasterCopies should fail over to Yukisbox: %v", err)
	}
	if got.Host != "Yukisbox" {
		t.Fatalf("served by %q, want Yukisbox", got.Host)
	}
	b, err := os.ReadFile(dest)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(b, payload) {
		t.Fatalf("downloaded %d bytes, want %d", len(b), len(payload))
	}
}

func TestUploadgTokenForAccountKey(t *testing.T) {
	t.Setenv("UPLOADG_TOKENS", "900|a,901|b")
	t.Setenv("UPLOADG_TOKEN", "")
	t.Setenv("UPLOADG_LEGACY_TOKENS", "700|old")
	t.Setenv("UPLOADG_LEGACY_TOKEN", "")
	key := uploader.MasterAccountKey(uploader.MasterQuotaProviderUploadg, "900|a")
	if got := uploadgTokenForAccountKey(key); got != "900|a" {
		t.Fatalf("token for key = %q, want 900|a", got)
	}
	legacy := uploader.MasterAccountKey(uploader.MasterQuotaProviderUploadg, "700|old")
	if got := uploadgTokenForAccountKey(legacy); got != "700|old" {
		t.Fatalf("legacy token for key = %q, want 700|old", got)
	}
	if got := uploadgTokenForAccountKey("unknown"); got != "" {
		t.Fatalf("unknown key resolved to %q", got)
	}
}
