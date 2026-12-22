package uploader

import (
	"fmt"
	"strings"
	"sync"
	"time"
)

// Probationary master hosts (AnonDrop, Yukisbox) are free transfer fallbacks:
// they are useful when the permanent/existing tiers fail, but they are new and
// can change or disappear without notice. After a short streak of consecutive
// failures the host is taken off the fleet for a cooldown instead of being
// retried on every recording. The state rides the existing host-backoff
// machinery, so it is published fleet-wide and visible in the admin page's
// "Upload Host Backoffs" panel (with a Clear button).
const (
	probationFailureThreshold = 3
	probationBackoffDuration  = 30 * time.Minute
)

var (
	probationMu        sync.Mutex
	probationFailures  = map[string]int{}
	probationThreshold = probationFailureThreshold
	probationCooldown  = probationBackoffDuration
)

// probationHosts is the set of free master-tier hosts that run under probation.
// Kept as a literal map to avoid importing host constants in circles.
func isProbationHost(host string) bool {
	return host == AnonDropHost || host == YukisboxHost
}

// checkProbationHost returns an error when a probation host is currently backed
// off locally or fleet-wide, or operator-disabled.
func checkProbationHost(host string) error {
	if isHostTimedOut(host) {
		return fmt.Errorf("%s: skipped — host on probation backoff until %s",
			strings.ToLower(host), hostTimedOutUntil(host).Format(time.RFC3339))
	}
	if isFleetHostBackedOff(host) {
		return fmt.Errorf("%s: skipped — fleet backoff until %s",
			strings.ToLower(host), fleetHostBackoffUntil(host).Format(time.RFC3339))
	}
	return nil
}

// recordProbationFailure bumps the host's consecutive-failure streak and arms a
// fleet-wide cooldown once the threshold is reached.
func recordProbationFailure(host string, err error) {
	if !isProbationHost(host) {
		return
	}
	reason := "unknown error"
	if err != nil {
		reason = firstLine(err.Error())
	}
	probationMu.Lock()
	probationFailures[host]++
	n := probationFailures[host]
	threshold := probationThreshold
	cooldown := probationCooldown
	if n >= threshold {
		probationFailures[host] = 0
	}
	probationMu.Unlock()
	if n >= threshold {
		disableHostFor(host, cooldown, fmt.Sprintf("probation: %d consecutive failures: %s", n, reason))
	}
}

// recordProbationSuccess resets the failure streak (does not clear an already
// armed operator/fleet backoff; a success can only have happened when no
// backoff was active).
func recordProbationSuccess(host string) {
	if !isProbationHost(host) {
		return
	}
	probationMu.Lock()
	delete(probationFailures, host)
	probationMu.Unlock()
}

// IsProbationMasterHost reports whether a master host runs under the
// consecutive-failure probation policy (shown on the admin page).
func IsProbationMasterHost(host string) bool { return isProbationHost(host) }

// ProbationFailureStreak returns the current consecutive-failure streak for a
// probation host (0 when healthy).
func ProbationFailureStreak(host string) int {
	probationMu.Lock()
	defer probationMu.Unlock()
	return probationFailures[host]
}

// ProbationFailureThreshold returns the configured failure threshold.
func ProbationFailureThreshold() int {
	probationMu.Lock()
	defer probationMu.Unlock()
	return probationThreshold
}

func resetProbationForTest() {
	probationMu.Lock()
	probationFailures = map[string]int{}
	probationThreshold = probationFailureThreshold
	probationCooldown = probationBackoffDuration
	probationMu.Unlock()
}
