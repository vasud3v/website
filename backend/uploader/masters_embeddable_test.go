package uploader

import "testing"

// TestIsEmbeddableMasterHost pins which archive-tier master hosts are also
// playable through the site's /api/player resolver. AnonDrop and MewPocket
// master copies are embeddable; every other master host is download-page only.
func TestIsEmbeddableMasterHost(t *testing.T) {
	cases := map[string]bool{
		"AnonDrop":     true,
		"MewPocket":    true,
		"Uploadg":      false,
		"GoFileMaster": false,
		"Yukisbox":     false,
		"Origrid":      false,
		"Hxfile":       false,
		"FreeDL":       false,
		"PeeStream":    false,
		"VikingFile":   false,
		"DoodStream":   false,
	}
	for host, want := range cases {
		if got := IsEmbeddableMasterHost(host); got != want {
			t.Errorf("IsEmbeddableMasterHost(%q) = %v, want %v", host, got, want)
		}
	}
}
