package processnode

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/teacat/chaturbate-dvr/uploader"
)

// TestLiveYukisboxMasterRoundtrip uploads a real file to Yukisbox with the
// production uploader (including the post-upload Range probe) and pulls it
// back through DownloadMaster with hash verification. Skipped unless
// YUKISBOX_LIVE=1.
func TestLiveYukisboxMasterRoundtrip(t *testing.T) {
	if os.Getenv("YUKISBOX_LIVE") != "1" {
		t.Skip("YUKISBOX_LIVE not set")
	}
	dir := t.TempDir()
	name := "chuglii-yukisbox-roundtrip.bin"
	payload := make([]byte, 1024*1024+321)
	for i := range payload {
		payload[i] = byte(i*19 + 3)
	}
	src := filepath.Join(dir, name)
	if err := os.WriteFile(src, payload, 0o644); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(payload)
	wantHash := hex.EncodeToString(sum[:])

	u := uploader.NewYukisboxUploader()
	if !u.Configured() {
		t.Fatal("Yukisbox uploader is disabled")
	}
	start := time.Now()
	link, err := u.UploadWithProgress(src, nil)
	if err != nil {
		t.Fatalf("upload: %v", err)
	}
	t.Logf("UPLOAD OK in %s -> %s", time.Since(start).Round(time.Second), link)

	dest := filepath.Join(dir, "downloaded.bin")
	host, err := DownloadMaster(context.Background(), map[string]string{uploader.YukisboxHost: link}, dest, name, wantHash, t.Logf)
	if err != nil {
		t.Fatalf("DownloadMaster: %v", err)
	}
	if host != uploader.YukisboxHost {
		t.Fatalf("served by %q, want %q", host, uploader.YukisboxHost)
	}
	got, err := os.ReadFile(dest)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, payload) {
		t.Fatalf("downloaded bytes differ (%d vs %d)", len(got), len(payload))
	}
	t.Logf("DOWNLOAD OK (sha256 verified, %d bytes)", len(got))
}
