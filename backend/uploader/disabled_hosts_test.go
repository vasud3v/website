package uploader

import "testing"

// TestSetDisabledHostsExcludesHostsFromAvailable is a regression test for the
// DISABLED_UPLOAD_HOSTS deadlist feature: a host listed as disabled must never
// be registered in the uploader's host set, so it is neither attempted on
// upload nor required by IsAlreadyFullyUploaded/configuredUploadHosts (both of
// which delegate to AvailableHosts).
func TestSetDisabledHostsExcludesHostsFromAvailable(t *testing.T) {
	old := globallyDisabled
	globallyDisabled = nil
	defer func() { globallyDisabled = old }()

	SetDisabledHosts([]string{"AnonMP4", "Dropload", "Streamtape"})
	defer SetDisabledHosts(nil)

	upl := NewMultiHostUploader("voe", "st-user", "st-key", "mix@a.c", "mix-tok", "", "", "", "drop-key", "", "", nil)

	hosts := map[string]bool{}
	for _, h := range upl.AvailableHosts() {
		hosts[h] = true
	}

	for _, disabled := range []string{"AnonMP4", "Dropload", "Streamtape"} {
		if hosts[disabled] {
			t.Errorf("disabled host %q still present in AvailableHosts(): %v", disabled, upl.AvailableHosts())
		}
	}
	for _, enabled := range []string{"GoFile", "VOE.sx", "Mixdrop"} {
		if !hosts[enabled] {
			t.Errorf("expected enabled host %q missing from AvailableHosts(): %v", enabled, upl.AvailableHosts())
		}
	}
}

func TestStreamainDisabledByDefault(t *testing.T) {
	old := globallyDisabled
	globallyDisabled = nil
	defer func() { globallyDisabled = old }()
	SetDisabledHosts(nil)
	t.Setenv("STREAMAIN_ENABLED", "")
	upl := NewMultiHostUploader("", "", "", "", "", "", "", "", "", "", "", nil)
	for _, h := range upl.AvailableHosts() {
		if h == "Streamain" {
			t.Fatalf("Streamain must be disabled by default while guest uploads are blocked; got %v", upl.AvailableHosts())
		}
	}
	t.Setenv("STREAMAIN_ENABLED", "1")
	upl2 := NewMultiHostUploader("", "", "", "", "", "", "", "", "", "", "", nil)
	found := false
	for _, h := range upl2.AvailableHosts() {
		if h == "Streamain" {
			found = true
		}
	}
	if !found {
		t.Fatalf("Streamain should register when STREAMAIN_ENABLED=1; got %v", upl2.AvailableHosts())
	}
}
