package processnode

import (
	"fmt"
	"testing"
)

func TestIsTransientRepairError(t *testing.T) {
	cases := []struct {
		err  error
		want bool
	}{
		{nil, false},
		{fmt.Errorf(`upload file: create tus upload failed with status 422: {"message":"Pending resumable upload buffer limit (10 GB) exceeded"}`), true},
		{fmt.Errorf("uploadg: host backed off (pending resumable buffer exhausted)"), true},
		{fmt.Errorf("uploadg: pending resumable upload byte budget full - deferred"), true},
		{fmt.Errorf("finalize tus upload failed with status 524: error code: 524"), true},
		{fmt.Errorf("daily upload budget exhausted"), false},
		{fmt.Errorf("yukisbox: upload HTTP 413: file exceeds Cloudflare upload limit"), false},
	}
	for _, tc := range cases {
		if got := isTransientRepairError(tc.err); got != tc.want {
			t.Errorf("isTransientRepairError(%v) = %v, want %v", tc.err, got, tc.want)
		}
	}
}
