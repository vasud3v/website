package channel

import (
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
)

// masterDeferredMarker is the stable text prefix carried by a deferred
// master-archive error. Only this text survives a pipeline retry (LastError is
// persisted to SQL), so classification is intentionally text-based — same
// approach as IsFFmpegSpawnFailureText.
const masterDeferredMarker = "master archive deferred"

// masterDeferredError means every eligible master-archive host was
// known-unavailable rather than broken: daily upload budget exhausted,
// probation/fleet backoff until a known time, operator-disabled, credential
// rejection, or an upload-slot contention skip. The recording is kept and
// retried when the earliest host reopens — it must NOT consume the pipeline's
// 3-attempt retry budget (that budget is for real failures).
type masterDeferredError struct {
	Until  time.Time
	Reason string
}

func (e *masterDeferredError) Error() string {
	until := e.Until
	if until.IsZero() {
		until = time.Now().Add(30 * time.Minute)
	}
	return fmt.Sprintf("%s until %s: %s", masterDeferredMarker, until.UTC().Format(time.RFC3339), e.Reason)
}

// DeferredUntil returns the earliest time any master host is expected to
// accept uploads again.
func (e *masterDeferredError) DeferredUntil() time.Time { return e.Until }

func isMasterDeferredError(err error) bool {
	if err == nil {
		return false
	}
	var de *masterDeferredError
	if errors.As(err, &de) {
		return true
	}
	return isMasterDeferredText(err.Error())
}

// isMasterDeferredText reports whether a persisted LastError string is a
// deferred master-archive error.
func isMasterDeferredText(s string) bool {
	return strings.Contains(s, masterDeferredMarker)
}

// masterDeferredUntil extracts the RFC3339 reopening time from a deferred
// error text. Returns ok=false when no timestamp can be parsed.
func masterDeferredUntil(s string) (time.Time, bool) {
	i := strings.Index(s, masterDeferredMarker+" until ")
	if i < 0 {
		return time.Time{}, false
	}
	rest := s[i+len(masterDeferredMarker+" until "):]
	m := rfc3339Re.FindString(rest)
	if m == "" {
		return time.Time{}, false
	}
	t, err := time.Parse(time.RFC3339, m)
	if err != nil {
		return time.Time{}, false
	}
	return t, true
}

type masterErrKind int

const (
	// masterErrReal is a genuine failure that should consume a retry.
	masterErrReal masterErrKind = iota
	// masterErrSizeSkip means this host can never accept this file (free cap).
	masterErrSizeSkip
	// masterErrDeferrable means the host is temporarily unavailable until a
	// known (or estimated) reopening time.
	masterErrDeferrable
)

// classifyMasterHostError decides whether a per-host master upload error is a
// genuine failure or a known-unavailable state, and returns the reopening time
// for deferrable states.
func classifyMasterHostError(err error, now time.Time) (masterErrKind, time.Time) {
	if err == nil {
		return masterErrReal, time.Time{}
	}
	lower := strings.ToLower(err.Error())

	// Per-file free-cap skips (never clears for this file).
	if strings.Contains(lower, "skipped: file larger than") ||
		strings.Contains(lower, "above the") && strings.Contains(lower, "ceiling") ||
		strings.Contains(lower, "above the") && strings.Contains(lower, "per-file cap") {
		return masterErrSizeSkip, time.Time{}
	}

	// Daily upload budget exhausted — reopens at the next UTC midnight (the
	// master quota ledger windows by UTC day).
	if strings.Contains(lower, "daily upload budget exhausted") {
		u := now.UTC()
		next := time.Date(u.Year(), u.Month(), u.Day(), 0, 0, 0, 0, time.UTC).Add(24 * time.Hour)
		return masterErrDeferrable, next
	}

	// Backoff / probation with an explicit RFC3339 reopening time.
	if strings.Contains(lower, "backoff until") || strings.Contains(lower, "backed off until") ||
		strings.Contains(lower, "auto re-enables at") {
		if t := parseLastTimestamp(err.Error()); !t.IsZero() {
			return masterErrDeferrable, t
		}
		return masterErrDeferrable, now.Add(15 * time.Minute)
	}

	// Rejected credentials: retrying the same keys cannot succeed until an
	// operator rotates them; park for a while instead of burning retries.
	if strings.Contains(lower, "invalid key") ||
		strings.Contains(lower, "configured keys rejected") ||
		strings.Contains(lower, "unauthorized") ||
		strings.Contains(lower, "account is disabled") {
		return masterErrDeferrable, now.Add(30 * time.Minute)
	}

	// Disabled / backed off without a timestamp.
	if strings.Contains(lower, "host backed off") ||
		strings.Contains(lower, "disabled") {
		return masterErrDeferrable, now.Add(30 * time.Minute)
	}

	// Slot contention is not the host being unavailable; park briefly rather
	// than burning a retry on a saturated upload slot.
	if strings.Contains(lower, "upload slot busy") ||
		strings.Contains(lower, "host saturated") {
		return masterErrDeferrable, now.Add(2 * time.Minute)
	}

	return masterErrReal, time.Time{}
}

var rfc3339Re = regexp.MustCompile(`\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})`)

// parseLastTimestamp returns the last RFC3339 timestamp found in s.
func parseLastTimestamp(s string) time.Time {
	var last time.Time
	for _, m := range rfc3339Re.FindAllString(s, -1) {
		if t, err := time.Parse(time.RFC3339, m); err == nil {
			last = t
		}
	}
	return last
}

// masterDeferralFromHostErrors aggregates per-host results. It returns a
// deferral error only when EVERY eligible primary host was either a permanent
// size skip (cannot take this file) or temporarily unavailable; a single real
// failure returns nil so the normal retry path can handle it.
func masterDeferralFromHostErrors(primaryHosts []string, hostErrs map[string]error, now time.Time) *masterDeferredError {
	if len(primaryHosts) == 0 {
		return nil
	}
	var earliest time.Time
	var reasons []string
	deferrable := 0
	for _, h := range primaryHosts {
		err, ok := hostErrs[h]
		if !ok {
			// Not attempted in this round (already archived on a prior attempt).
			return nil
		}
		kind, until := classifyMasterHostError(err, now)
		switch kind {
		case masterErrReal:
			return nil
		case masterErrSizeSkip:
			reasons = append(reasons, fmt.Sprintf("%s: file too large", h))
		case masterErrDeferrable:
			deferrable++
			reasons = append(reasons, fmt.Sprintf("%s: %s", h, shortErrText(err.Error())))
			if earliest.IsZero() || (!until.IsZero() && until.Before(earliest)) {
				earliest = until
			}
		}
	}
	if deferrable == 0 || earliest.IsZero() {
		return nil
	}
	return &masterDeferredError{Until: earliest, Reason: strings.Join(reasons, "; ")}
}

func shortErrText(s string) string {
	s = strings.Join(strings.Fields(s), " ")
	if len(s) > 160 {
		s = s[:157] + "..."
	}
	return s
}
