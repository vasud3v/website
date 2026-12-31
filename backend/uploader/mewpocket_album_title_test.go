package uploader

import (
	"testing"
	"time"
)

func TestFormatRolloverAlbumTitleStripsRepeatedDates(t *testing.T) {
	now := time.Date(2026, 12, 30, 4, 30, 0, 0, time.UTC)
	cases := []struct {
		name     string
		base     string
		oldTitle string
		want     string
	}{
		{
			name:     "already repeated dates",
			base:     "Chuglii Sprites & Previews",
			oldTitle: "Chuglii Sprites & Previews 2026-12-28 2026-12-28 2026-12-28 2026-12-29 2026-12-29 2026-12-29 2026-12-30",
			want:     "Chuglii Sprites & Previews 2026-12-30",
		},
		{
			name:     "single previous date",
			base:     "Chuglii Thumbnails",
			oldTitle: "Chuglii Thumbnails 2026-12-29",
			want:     "Chuglii Thumbnails 2026-12-30",
		},
		{
			name:     "empty old title uses base",
			base:     "Chuglii Thumbnails",
			oldTitle: "",
			want:     "Chuglii Thumbnails 2026-12-30",
		},
		{
			name:     "custom base name preserved",
			base:     "Chuglii Videos",
			oldTitle: "My Custom Archive 2026-12-28 2026-12-29",
			want:     "My Custom Archive 2026-12-30",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := formatRolloverAlbumTitle(tc.base, tc.oldTitle, now); got != tc.want {
				t.Fatalf("got %q, want %q", got, tc.want)
			}
		})
	}
}
