package uploader

import (
	"errors"
	"testing"
)

func TestIsCloudflareOriginDown(t *testing.T) {
	cases := []struct {
		name string
		err  error
		want bool
	}{
		{"lulustream 521", errors.New("get upload server failed with status 521: error code: 521"), true},
		{"mewpocket 530", errors.New("mewpocket: status 530: <!doctype html>"), true},
		{"timeout 522", errors.New("HTTP 522: error code: 522"), true},
		{"unreachable 523", errors.New("upload failed with status 523"), true},
		{"normal 500", errors.New("complete-upload failed with status 500"), false},
		{"rate limit 429", errors.New("upload failed with status 429"), false},
		{"nil error", nil, false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := isCloudflareOriginDown(tc.err); got != tc.want {
				t.Fatalf("isCloudflareOriginDown(%v) = %v, want %v", tc.err, got, tc.want)
			}
		})
	}
}
