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

// TestLiveAnonDropMasterRoundtrip uploads a real multi-chunk file to AnonDrop
// with the production uploader, pulls it back through the processor's
// DownloadMaster path (page -> direct URL -> Range GET -> hash verify), and
// deletes the test file again.
//
// Skipped unless ANONDROP_LIVE=1.
func TestLiveAnonDropMasterRoundtrip(t *testing.T) {
	if os.Getenv("ANONDROP_LIVE") != "1" {
		t.Skip("ANONDROP_LIVE not set")
	}
	dir := t.TempDir()
	name := "chuglii-anondrop-roundtrip.bin"
	// 10 MiB crosses the 9 MiB chunk boundary, so the parallel chunk path and
	// endupload finalization are both exercised.
	payload := make([]byte, 10*1024*1024+123)
	for i := range payload {
		payload[i] = byte(i*37 + 11)
	}
	src := filepath.Join(dir, name)
	if err := os.WriteFile(src, payload, 0o644); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(payload)
	wantHash := hex.EncodeToString(sum[:])

	u := uploader.NewAnonDropUploader()
	if !u.Configured() {
		t.Fatal("AnonDrop uploader is disabled")
	}
	start := time.Now()
	var lastCur, lastTotal int64
	link, err := u.UploadWithProgress(src, func(host string, cur, total int64) {
		lastCur, lastTotal = cur, total
	})
	if err != nil {
		t.Fatalf("upload: %v", err)
	}
	t.Logf("UPLOAD OK in %s -> %s (progress %d/%d)", time.Since(start).Round(time.Second), link, lastCur, lastTotal)
	if lastCur != int64(len(payload)) || lastTotal != int64(len(payload)) {
		t.Fatalf("progress = %d/%d, want %d/%d", lastCur, lastTotal, len(payload), len(payload))
	}

	dest := filepath.Join(dir, "downloaded.bin")
	host, err := DownloadMaster(context.Background(), map[string]string{uploader.AnonDropHost: link}, dest, name, wantHash, t.Logf)
	if err != nil {
		t.Fatalf("DownloadMaster: %v", err)
	}
	if host != uploader.AnonDropHost {
		t.Fatalf("served by %q, want %q", host, uploader.AnonDropHost)
	}
	got, err := os.ReadFile(dest)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, payload) {
		t.Fatalf("downloaded bytes differ (%d vs %d)", len(got), len(payload))
	}
	t.Logf("DOWNLOAD OK (sha256 verified, %d bytes)", len(got))

	if err := u.DeleteLink(link); err != nil {
		t.Fatalf("DeleteLink: %v", err)
	}
	t.Logf("DELETE OK")
}
