package uploader

import (
	"errors"
	"strings"
	"testing"
	"time"
)

func TestProbationBackoffAfterConsecutiveFailures(t *testing.T) {
	clearTimedDisablesForTest()
	resetProbationForTest()
	t.Cleanup(func() { clearTimedDisablesForTest(); resetProbationForTest() })

	// A success resets the streak, so intermittent failures never accumulate.
	recordProbationFailure(AnonDropHost, errors.New("probe: HTTP 503"))
	recordProbationFailure(AnonDropHost, errors.New("probe: HTTP 503"))
	recordProbationSuccess(AnonDropHost)
	for i := 0; i < 2; i++ {
		recordProbationFailure(AnonDropHost, errors.New("probe: HTTP 503"))
	}
	if isHostTimedOut(AnonDropHost) {
		t.Fatal("host must not be backed off before the failure threshold")
	}

	// The third consecutive failure arms the fleet-wide probation backoff.
	recordProbationFailure(AnonDropHost, errors.New("probe: HTTP 503"))
	if !isHostTimedOut(AnonDropHost) {
		t.Fatal("host must be backed off after the failure threshold")
	}
	if until := hostTimedOutUntil(AnonDropHost); !until.After(time.Now()) {
		t.Fatalf("backoff expiry %v is not in the future", until)
	}
	if err := checkProbationHost(AnonDropHost); err == nil || !strings.Contains(err.Error(), "probation backoff") {
		t.Fatalf("checkProbationHost should report probation backoff, got %v", err)
	}

	// ClearHostBackoff lifts the probation window and resets the streak.
	ClearHostBackoff(AnonDropHost)
	if isHostTimedOut(AnonDropHost) {
		t.Fatal("ClearHostBackoff must lift the probation backoff")
	}
	if err := checkProbationHost(AnonDropHost); err != nil {
		t.Fatalf("checkProbationHost after clear: %v", err)
	}

	// Non-probation hosts are not tracked.
	recordProbationFailure("Uploadg", errors.New("x"))
	if isHostTimedOut("Uploadg") {
		t.Fatal("non-probation host must not enter probation backoff")
	}
}

func TestProbationBackoffIsFleetVisibleState(t *testing.T) {
	clearTimedDisablesForTest()
	resetProbationForTest()
	t.Cleanup(func() { clearTimedDisablesForTest(); resetProbationForTest() })

	// Simulate a peer node publishing a fleet backoff for Yukisbox.
	setFleetHostBackoff(YukisboxHost, time.Now().Add(10*time.Minute))
	t.Cleanup(func() { ClearHostBackoff(YukisboxHost) })
	if err := checkProbationHost(YukisboxHost); err == nil || !strings.Contains(err.Error(), "fleet backoff") {
		t.Fatalf("fleet backoff should block probation host, got %v", err)
	}
}
