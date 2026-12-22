package router

import (
	"strings"
	"testing"

	"github.com/teacat/chaturbate-dvr/uploader"
)

func TestLoadMasterFallbacksShowsCapsProbationAndBackoff(t *testing.T) {
	backoffs := []HostBackoffView{
		{Host: uploader.AnonDropHost, Remaining: "25m", Reason: "probation: 3 consecutive failures: probe: HTTP 503"},
	}
	rows := loadMasterFallbacks(backoffs)
	if len(rows) != len(uploader.MasterHosts) {
		t.Fatalf("rows = %d, want %d", len(rows), len(uploader.MasterHosts))
	}
	byHost := map[string]MasterFallbackView{}
	for _, r := range rows {
		byHost[r.Host] = r
	}
	if got := byHost["Uploadg"]; got.Role != "permanent archive" || got.FileCap != "no file cap" {
		t.Fatalf("Uploadg row = %+v", got)
	}
	ad := byHost[uploader.AnonDropHost]
	if ad.Role != "probation fallback" {
		t.Fatalf("AnonDrop role = %q, want probation fallback", ad.Role)
	}
	if ad.Status != "backed off" || !strings.Contains(ad.Reason, "probation") || ad.Resumes != "25m" || !ad.Clearable {
		t.Fatalf("AnonDrop backoff row = %+v", ad)
	}
	yb := byHost[uploader.YukisboxHost]
	if yb.FileCap != "2 GB" || yb.Role != "probation fallback" {
		t.Fatalf("Yukisbox row = %+v, want 2 GB probation fallback", yb)
	}
	if rows[0].Order != 1 || rows[len(rows)-1].Host != uploader.YukisboxHost {
		t.Fatalf("unexpected waterfall order: %+v", rows)
	}
}
