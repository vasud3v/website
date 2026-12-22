package processnode

import (
	"errors"
	"fmt"
	"strings"
	"testing"
)

func TestUploadgDownloadOutcomePerTokenVsGlobalQuota(t *testing.T) {
	// All tried tokens hit quota and none ruled itself out: global outage.
	if err := uploadgDownloadOutcome(false, true, 0, nil, "x.mp4"); !errors.Is(err, errUploadgQuotaExhausted) {
		t.Fatalf("all-quota outcome = %v, want errUploadgQuotaExhausted", err)
	}
	// Some tokens said "not mine" and the owner token is in quota cooldown:
	// only this job waits; it must NOT arm the global outage breaker.
	err := uploadgDownloadOutcome(true, true, 0, nil, "x.mp4")
	if !errors.Is(err, errUploadgOwnerQuotaDeferred) {
		t.Fatalf("owner-quota outcome = %v, want errUploadgOwnerQuotaDeferred", err)
	}
	if isUploadgQuotaError(err) {
		t.Fatalf("owner-quota deferral must not match isUploadgQuotaError: %v", err)
	}
	// A cooled (skipped) legacy token may own the file while active tokens
	// said "not mine": defer, do not mark the master permanently missing.
	err = uploadgDownloadOutcome(true, false, 1, nil, "x.mp4")
	if !errors.Is(err, errUploadgOwnerQuotaDeferred) {
		t.Fatalf("cooled-owner outcome = %v, want errUploadgOwnerQuotaDeferred", err)
	}
	// Every token usable and none owns the file: permanent missing.
	err = uploadgDownloadOutcome(true, false, 0, nil, "x.mp4")
	if err == nil || !strings.Contains(err.Error(), "not found in any configured account") {
		t.Fatalf("not-owned outcome = %v", err)
	}
	if !strings.Contains(err.Error(), "not found in any configured account") {
		t.Fatalf("missing owner error must stay descriptive: %v", err)
	}
}

func TestUploadgOwnerQuotaMatchedThroughWrappedDownloadError(t *testing.T) {
	wrapped := fmt.Errorf("download master: all master downloads failed: Uploadg: %v", errUploadgOwnerQuotaDeferred)
	if !isUploadgOwnerQuotaError(wrapped) {
		t.Fatalf("wrapped owner quota error not detected: %v", wrapped)
	}
	if isUploadgQuotaError(wrapped) {
		t.Fatalf("owner quota deferral must not trigger global quota breaker: %v", wrapped)
	}
}
