package processnode

import (
	"testing"

	"github.com/teacat/chaturbate-dvr/database"
	"github.com/teacat/chaturbate-dvr/entity"
	"github.com/teacat/chaturbate-dvr/server"
)

// TestEmbeddableMasterLinksFromJournal pins that only live AnonDrop/MewPocket
// success rows (with a link) are returned; failed/deleted rows and other
// master hosts (Uploadg, GoFileMaster, Yukisbox, ...) are excluded.
func TestEmbeddableMasterLinksFromJournal(t *testing.T) {
	entries := []database.UploadJournal{
		{Host: "Uploadg", Status: "success", Link: "https://uploadg.com/drive/s/x"},
		{Host: "GoFileMaster", Status: "success", Link: "https://gofile.io/d/x"},
		{Host: "Yukisbox", Status: "success", Link: "https://yukisbox.io/f/x"},
		{Host: "AnonDrop", Status: "success", Link: "https://anondrop.net/e/abc"},
		{Host: "MewPocket", Status: "success", Link: "https://mew-pocket.de5.net/files/abc"},
		{Host: "AnonDrop", Status: "failed", Link: ""},
		{Host: "MewPocket", Status: "deleted", Link: ""},
		{Host: "AnonDrop", Status: "success", Link: ""},
	}
	got := embeddableMasterLinksFromJournal(entries)
	want := map[string]string{
		"AnonDrop":  "https://anondrop.net/e/abc",
		"MewPocket": "https://mew-pocket.de5.net/files/abc",
	}
	if len(got) != len(want) {
		t.Fatalf("got %v, want %v", got, want)
	}
	for host, link := range want {
		if got[host] != link {
			t.Errorf("got[%s] = %q, want %q", host, got[host], link)
		}
	}
}

// TestMergeEmbeddableMasterLinksFromLocalJournal verifies that persistRecording
// merges the live AnonDrop/MewPocket journal links into the playback link map
// without leaking other master hosts.
func TestMergeEmbeddableMasterLinksFromLocalJournal(t *testing.T) {
	oldConfig := server.Config
	server.Config = &entity.Config{OutputDir: t.TempDir()}
	defer func() { server.Config = oldConfig }()

	fileHash := "testhash123"
	// Ignore the returned error: without a Supabase client the local journal
	// write still succeeds, and LoadJournalByHash falls back to local.
	_ = server.SaveJournalEntry(fileHash, "f.mp4", "AnonDrop", "success", "https://anondrop.net/e/abc", 0, "")
	_ = server.SaveJournalEntry(fileHash, "f.mp4", "MewPocket", "success", "https://mew-pocket.de5.net/files/abc", 0, "")
	_ = server.SaveJournalEntry(fileHash, "f.mp4", "Uploadg", "success", "https://uploadg.com/drive/s/x", 0, "")

	links := map[string]string{"VikingFile": "https://vikingfile.com/f/x"}
	merged := mergeEmbeddableMasterLinks(links, fileHash)
	want := map[string]string{
		"VikingFile": "https://vikingfile.com/f/x",
		"AnonDrop":   "https://anondrop.net/e/abc",
		"MewPocket":  "https://mew-pocket.de5.net/files/abc",
	}
	if len(merged) != len(want) {
		t.Fatalf("merged = %v, want %v", merged, want)
	}
	for host, link := range want {
		if merged[host] != link {
			t.Errorf("merged[%s] = %q, want %q", host, merged[host], link)
		}
	}
	if _, ok := merged["Uploadg"]; ok {
		t.Errorf("Uploadg (non-embeddable master) must not be merged: %v", merged)
	}
}

// TestMergeEmbeddableMasterLinksWithoutFileHash verifies the no-op when there
// is no file hash to look the journal up by.
func TestMergeEmbeddableMasterLinksWithoutFileHash(t *testing.T) {
	links := map[string]string{"VikingFile": "https://vikingfile.com/f/x"}
	merged := mergeEmbeddableMasterLinks(links, "")
	if len(merged) != 1 || merged["VikingFile"] != links["VikingFile"] {
		t.Fatalf("merged = %v, want the input map unchanged", merged)
	}
}
