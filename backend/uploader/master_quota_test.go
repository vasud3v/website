package uploader

import (
	"strings"
	"testing"
)

func TestMasterAccountKeyStableAndNonSecret(t *testing.T) {
	a := MasterAccountKey(MasterQuotaProviderUploadg, "800|super-secret")
	b := MasterAccountKey(MasterQuotaProviderUploadg, "800|super-secret")
	if a != b || len(a) != 16 {
		t.Fatalf("fingerprint unstable or wrong length: %q vs %q", a, b)
	}
	if strings.Contains(a, "super-secret") || strings.Contains(a, "800") {
		t.Fatalf("fingerprint leaks token material: %q", a)
	}
	if c := MasterAccountKey(MasterQuotaProviderUploadg, "801|super-secret"); c == a {
		t.Fatal("different tokens must have different fingerprints")
	}
	if c := MasterAccountKey(MasterQuotaProviderGoFile, "800|super-secret"); c == a {
		t.Fatal("different providers must have different fingerprints")
	}
}

func TestMasterQuotaPoliciesDefaultAndOverride(t *testing.T) {
	t.Setenv("UPLOADG_DAILY_UPLOAD_CAP", "")
	t.Setenv("UPLOADG_DAILY_DOWNLOAD_LIMIT", "")
	t.Setenv("UPLOADG_DAILY_DOWNLOAD_SAFETY", "")
	p := uploadgQuotaPolicy()
	if p.UploadCap != 40 || p.ProviderLimit != 50 || p.SafetyReserve != 10 {
		t.Fatalf("uploadg defaults = %+v, want cap=40 limit=50 safety=10", p)
	}
	t.Setenv("UPLOADG_DAILY_UPLOAD_CAP", "25")
	t.Setenv("UPLOADG_DAILY_DOWNLOAD_LIMIT", "30")
	t.Setenv("UPLOADG_DAILY_DOWNLOAD_SAFETY", "5")
	p = uploadgQuotaPolicy()
	if p.UploadCap != 25 || p.ProviderLimit != 30 || p.SafetyReserve != 5 {
		t.Fatalf("uploadg overrides = %+v", p)
	}

	t.Setenv("GOFILE_DAILY_UPLOAD_CAP", "")
	t.Setenv("GOFILE_DAILY_DOWNLOAD_LIMIT", "")
	t.Setenv("GOFILE_TRAFFIC_LIMIT_BYTES", "")
	t.Setenv("GOFILE_TRAFFIC_WINDOW_DAYS", "")
	g := gofileQuotaPolicy()
	if g.UploadCap != 40 || g.ProviderLimit != 50 || g.SafetyReserve != 10 || g.WindowDays != 30 {
		t.Fatalf("gofile defaults = %+v", g)
	}
	if g.TrafficLimitBytes != 0 {
		t.Fatalf("gofile traffic limit should default off until verified live, got %d", g.TrafficLimitBytes)
	}
}

func TestTokensExcluding(t *testing.T) {
	toks := []string{"800|a", "801|b", "802|c"}
	excluded := map[string]bool{MasterAccountKey(MasterQuotaProviderUploadg, "801|b"): true}
	got := tokensExcluding(MasterQuotaProviderUploadg, toks, excluded)
	if len(got) != 2 || got[0] != "800|a" || got[1] != "802|c" {
		t.Fatalf("tokensExcluding = %v", got)
	}
	if got := tokensExcluding(MasterQuotaProviderUploadg, toks, nil); len(got) != 3 {
		t.Fatalf("nil exclusion changed token list: %v", got)
	}
}

func TestPrimaryAndEmergencyMasterHosts(t *testing.T) {
	t.Setenv("UPLOADG_TOKEN", "1|tok")
	t.Setenv("ANONDROP_DISABLED", "")
	t.Setenv("YUKISBOX_DISABLED", "")
	t.Setenv("GOFILE_MASTER_DISABLED", "")
	t.Setenv("MEWPOCKET_BASE_URL", "https://mew-pocket.example")
	t.Setenv("MEWPOCKET_USERHASH", "uh")
	t.Setenv("MEWPOCKET_MAX_FILE", "8gb")

	m := NewMastersUploader()
	// 50 MiB fits under Yukisbox's default 95 MiB Cloudflare proxy cap.
	primary := m.PrimaryHostsForSize(50 << 20)
	want := []string{"Uploadg", "GoFileMaster", "AnonDrop", "Yukisbox"}
	if len(primary) != len(want) {
		t.Fatalf("primary hosts = %v, want %v", primary, want)
	}
	for i := range want {
		if primary[i] != want[i] {
			t.Fatalf("primary[%d] = %q, want %q (%v)", i, primary[i], want[i], primary)
		}
	}
	for _, h := range primary {
		if h == EmergencyFallbackMasterHost {
			t.Fatal("MewPocket must never be in the primary fan-out")
		}
	}
	fb := m.EmergencyFallbackHostsForSize(1 << 30)
	if len(fb) != 1 || fb[0] != EmergencyFallbackMasterHost {
		t.Fatalf("emergency fallback = %v, want [MewPocket]", fb)
	}
	// Files over Yukisbox's default 95 MiB proxy cap skip Yukisbox in the primary fan-out.
	for _, sz := range []int64{1 << 30, 4 << 30} {
		big := m.PrimaryHostsForSize(sz)
		if len(big) != 3 || big[0] != "Uploadg" || big[1] != "GoFileMaster" || big[2] != "AnonDrop" {
			t.Fatalf("%d-byte primary hosts = %v", sz, big)
		}
	}
}

func TestIsDurableMasterHost(t *testing.T) {
	for _, h := range []string{"Uploadg", AnonDropHost, YukisboxHost} {
		if !IsDurableMasterHost(h) {
			t.Fatalf("%s must be durable", h)
		}
	}
	for _, h := range []string{"GoFileMaster", "MewPocket", "Origrid", ""} {
		if IsDurableMasterHost(h) {
			t.Fatalf("%s must not be durable", h)
		}
	}
}
