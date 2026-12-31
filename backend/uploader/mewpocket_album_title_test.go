package uploader

import (
	"strings"
	"testing"
	"time"
)

func TestFormatRolloverAlbumTitleHandlesAllEdgeCases(t *testing.T) {
	now := time.Date(2026, 12, 31, 5, 30, 0, 0, time.UTC)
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
			want:     "Chuglii Sprites & Previews 2026-12-31 05:30",
		},
		{
			name:     "previous timestamp stripped on rollover",
			base:     "Chuglii Thumbnails",
			oldTitle: "Chuglii Thumbnails 2026-12-30 14:22",
			want:     "Chuglii Thumbnails 2026-12-31 05:30",
		},
		{
			name:     "date followed by part suffix stripped",
			base:     "Chuglii Thumbnails",
			oldTitle: "Chuglii Thumbnails 2026-12-30 (part 2)",
			want:     "Chuglii Thumbnails 2026-12-31 05:30",
		},
		{
			name:     "date followed by hash counter stripped",
			base:     "Chuglii Videos",
			oldTitle: "Chuglii Videos 2026-12-30 #3",
			want:     "Chuglii Videos 2026-12-31 05:30",
		},
		{
			name:     "date-only old title falls back to base",
			base:     "Chuglii Thumbnails",
			oldTitle: "2026-12-30",
			want:     "Chuglii Thumbnails 2026-12-31 05:30",
		},
		{
			name:     "empty old title uses base",
			base:     "Chuglii Thumbnails",
			oldTitle: "",
			want:     "Chuglii Thumbnails 2026-12-31 05:30",
		},
		{
			name:     "custom base name preserved",
			base:     "Chuglii Videos",
			oldTitle: "My Custom Archive 2026-12-28 2026-12-29",
			want:     "My Custom Archive 2026-12-31 05:30",
		},
		{
			name:     "overly long custom base truncated to max length",
			base:     "Chuglii Videos",
			oldTitle: strings.Repeat("A", 120) + " 2026-12-30",
			want:     strings.Repeat("A", mewPocketMaxAlbumTitleLen-len("2026-12-31 05:30")-1) + " 2026-12-31 05:30",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := formatRolloverAlbumTitle(tc.base, tc.oldTitle, now)
			if got != tc.want {
				t.Fatalf("got %q, want %q", got, tc.want)
			}
			if len([]rune(got)) > mewPocketMaxAlbumTitleLen {
				t.Fatalf("title length %d exceeds max %d: %q", len([]rune(got)), mewPocketMaxAlbumTitleLen, got)
			}
		})
	}
}
