package channel

import (
	"errors"
	"strings"
	"testing"
	"time"
)

func TestClassifyMasterHostError(t *testing.T) {
	now := time.Date(2027, 1, 2, 10, 30, 0, 0, time.UTC)
	cases := []struct {
		name      string
		err       error
		wantKind  masterErrKind
		wantUntil time.Time
	}{
		{
			name:      "daily budget exhausted defers to next UTC midnight",
			err:       errors.New("Uploadg daily upload budget exhausted — all 8 configured accounts at cap 40/day"),
			wantKind:  masterErrDeferrable,
			wantUntil: time.Date(2027, 1, 3, 0, 0, 0, 0, time.UTC),
		},
		{
			name:      "probation backoff parses timestamp",
			err:       errors.New("anondrop: skipped — host on probation backoff until 2027-01-02T11:00:00Z"),
			wantKind:  masterErrDeferrable,
			wantUntil: time.Date(2027, 1, 2, 11, 0, 0, 0, time.UTC),
		},
		{
			name:     "size ceiling is a permanent per-file skip",
			err:      errors.New("mewpocket: file is 3468204421 bytes, above the 2147483648-byte tier ceiling — skipped"),
			wantKind: masterErrSizeSkip,
		},
		{
			name:     "free cap is a permanent per-file skip",
			err:      errors.New("skipped: file larger than Yukisbox's 95 MB free cap (3468204421 bytes)"),
			wantKind: masterErrSizeSkip,
		},
		{
			name:     "all keys rejected is deferrable (not host probation)",
			err:      errors.New("anondrop: all 3 configured keys rejected (Invalid key) — rotate ANONDROP_KEYS"),
			wantKind: masterErrDeferrable,
		},
		{
			name:     "real failure stays real",
			err:      errors.New("uploadg: connection reset by peer"),
			wantKind: masterErrReal,
		},
	}
	for _, tc := range cases {
		kind, until := classifyMasterHostError(tc.err, now)
		if kind != tc.wantKind {
			t.Errorf("%s: kind = %v, want %v", tc.name, kind, tc.wantKind)
		}
		if tc.wantKind == masterErrDeferrable && !tc.wantUntil.IsZero() && !until.Equal(tc.wantUntil) {
			t.Errorf("%s: until = %s, want %s", tc.name, until, tc.wantUntil)
		}
	}
}

func TestMasterDeferralFromHostErrors(t *testing.T) {
	now := time.Date(2027, 1, 2, 10, 30, 0, 0, time.UTC)
	quota := errors.New("Uploadg daily upload budget exhausted")
	backoff := errors.New("anondrop: skipped — host on probation backoff until 2027-01-02T10:45:00Z")
	realErr := errors.New("connection reset")
	sizeSkip := errors.New("skipped: file larger than Yukisbox's 95 MB free cap (120000000 bytes)")

	// All unavailable → deferral at earliest reopening time (10:45 beats midnight).
	got := masterDeferralFromHostErrors([]string{"Uploadg", "AnonDrop", "Yukisbox"}, map[string]error{
		"Uploadg":  quota,
		"AnonDrop": backoff,
		"Yukisbox": sizeSkip,
	}, now)
	if got == nil {
		t.Fatal("expected deferral when all primary hosts are unavailable")
	}
	wantUntil := time.Date(2027, 1, 2, 10, 45, 0, 0, time.UTC)
	if !got.Until.Equal(wantUntil) {
		t.Errorf("Until = %s, want %s", got.Until, wantUntil)
	}
	if !strings.Contains(got.Error(), masterDeferredMarker+" until 2027-01-02T10:45:00Z") {
		t.Errorf("error text not classifiable: %q", got.Error())
	}
	if !isMasterDeferredError(got) || !isMasterDeferredText(got.Error()) {
		t.Errorf("deferral error not recognised")
	}
	if parsed, ok := masterDeferredUntil(got.Error()); !ok || !parsed.Equal(wantUntil) {
		t.Errorf("masterDeferredUntil = %v, %v", parsed, ok)
	}

	// One real failure → no deferral (normal retry path handles it).
	if got := masterDeferralFromHostErrors([]string{"Uploadg", "AnonDrop"}, map[string]error{
		"Uploadg":  quota,
		"AnonDrop": realErr,
	}, now); got != nil {
		t.Errorf("expected nil when a host failed for real, got %v", got)
	}

	// All size skips → no deferral (file can never be archived).
	if got := masterDeferralFromHostErrors([]string{"Yukisbox"}, map[string]error{
		"Yukisbox": sizeSkip,
	}, now); got != nil {
		t.Errorf("expected nil when all hosts are permanent size skips, got %v", got)
	}
}

func TestPipelineRetryDelayHonoursMasterDeferral(t *testing.T) {
	until := time.Now().UTC().Add(2 * time.Hour).Truncate(time.Second)
	msg := (&masterDeferredError{Until: until, Reason: "quota"}).Error()
	got := pipelineRetryDelay(1, msg)
	// ~2h minus the tiny elapsed difference; allow generous window.
	if got < 90*time.Minute || got > 2*time.Hour+time.Minute {
		t.Errorf("pipelineRetryDelay deferred = %v, want ~2h", got)
	}
	// Past deadline floors at one minute instead of hot-looping.
	past := (&masterDeferredError{Until: time.Now().UTC().Add(-time.Hour), Reason: "quota"}).Error()
	if got := pipelineRetryDelay(1, past); got != time.Minute {
		t.Errorf("past deferral delay = %v, want 1m", got)
	}
}
