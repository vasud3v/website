package uploader

import (
	"errors"
	"testing"
)

func TestIsHostDeadIgnoresRedirectTo50xAndLoopback(t *testing.T) {
	cases := []struct {
		name string
		err  error
		want bool
	}{
		{
			name: "doodstream 50x loopback redirect",
			err:  errors.New(`upload file: do request: Post "https://odw7bf.dood.video/50x.html": dial tcp 127.0.0.1:443: connectex: No connection could be made because the target machine actively refused it.`),
			want: false,
		},
		{
			name: "ipv6 loopback dial error",
			err:  errors.New(`dial tcp [::1]:443: connectex: connection refused`),
			want: false,
		},
		{
			name: "real remote host connection timeout",
			err:  errors.New(`dial tcp 1.2.3.4:443: connectex: A connection attempt failed`),
			want: true,
		},
		{
			name: "dns no such host",
			err:  errors.New(`no such host`),
			want: true,
		},
		{
			name: "complete-upload 500 stays transient",
			err:  errors.New(`complete-upload failed with status 500`),
			want: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := isHostDead(tc.err); got != tc.want {
				t.Fatalf("isHostDead(%q) = %v, want %v", tc.err, got, tc.want)
			}
		})
	}
}
