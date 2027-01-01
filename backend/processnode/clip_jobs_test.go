package processnode

import (
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/teacat/chaturbate-dvr/database"
)

func TestSummarizeFFmpegStderrKeepsRootCause(t *testing.T) {
	raw := "Input #0, mov,mp4,m4a,3gp,3g2,mj2\r\n" +
		"Metadata:\r\n" +
		"major_brand     : isom\r\n" +
		"encoder         : Lavf63.16.100\r\n" +
		"Duration: 00:22:00.15, start: 0.000000, bitrate: 3101 kb/s\r\n" +
		"Stream #0:0[0x1]: Video: h264\r\n" +
		"frame=   90 fps= 87 q=31.0 size= 0KiB time=00:00:01.00 bitrate=0.0kbits/s speed=3.1x\r\n" +
		"[in#0 @ 000001] Error opening input: I/O error\r\n" +
		"Error opening input file https://example.invalid/clip.mp4\r\n" +
		"frame=  188 fps= 90 q=31.0 size= 768KiB time=00:00:02.10 speed=3.5x\r\n"
	got := summarizeFFmpegStderr(raw, 500)
	if !strings.Contains(got, "Error opening input") {
		t.Fatalf("expected root cause in summary, got %q", got)
	}
	if strings.Contains(got, "frame=") {
		t.Fatalf("progress lines should be stripped, got %q", got)
	}
}

func TestPrioritizeRecordingSources(t *testing.T) {
	links := []database.RecordingSourceLink{
		{Host: "Unknown", URL: "https://x/unknown"},
		{Host: "MewPocket", URL: "https://x/mew"},
		{Host: "Catbox", URL: "https://x/cat"},
		{Host: "MewPocket", URL: "https://x/mew"},
		{Host: "AnonDrop", URL: ""},
		{Host: "FileDitch", URL: "https://x/fd"},
		// Page-only archive hosts cannot be cut by ffmpeg directly and should
		// not burn the per-source timeout.
		{Host: "GoFile", URL: "https://gofile.io/d/abc123"},
		{Host: "DoodStream", URL: "https://dood.to/e/abc123"},
		{Host: "Streamtape", URL: "https://streamtape.com/e/abc123/"},
	}
	got := prioritizeRecordingSources(links)
	want := []string{"https://x/mew", "https://x/cat", "https://x/fd", "https://x/unknown"}
	if len(got) != len(want) {
		t.Fatalf("got %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("got %v, want %v", got, want)
		}
	}
}

func TestClipJobShouldRetry(t *testing.T) {
	if !clipJobShouldRetry(1, 3) {
		t.Fatal("attempt 1 should retry")
	}
	if clipJobShouldRetry(3, 3) {
		t.Fatal("attempt 3 should not retry")
	}
	if clipJobShouldRetry(1, 0) != clipJobShouldRetry(1, 3) {
		t.Fatal("zero max attempts should default to 3")
	}
}

func TestCutClipRejectsOversizedDuration(t *testing.T) {
	_, err := cutClip(nil, "x", 0, 120.5, "out.mp4", "out.jpg")
	if err == nil || !strings.Contains(err.Error(), "exceeds") {
		t.Fatalf("expected oversized duration error, got %v", err)
	}
}

func TestFailClipAttemptRequeuesJob(t *testing.T) {
	var clipPatchBody, jobPatchBody string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPatch && strings.HasPrefix(r.URL.RawQuery, "id=eq.c1"):
			b, _ := io.ReadAll(r.Body)
			clipPatchBody = string(b)
			w.WriteHeader(http.StatusNoContent)
		case r.Method == http.MethodPatch && strings.HasPrefix(r.URL.RawQuery, "clip_id=eq.c1"):
			b, _ := io.ReadAll(r.Body)
			jobPatchBody = string(b)
			w.WriteHeader(http.StatusNoContent)
		default:
			t.Errorf("unexpected request: %s %s", r.Method, r.URL)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()
	c := database.NewClient(srv.URL, "test-key")
	clip := &database.Clip{ID: "c1"}
	job := &database.ClipJob{ClipID: "c1", Attempts: 1, MaxAttempts: 3}
	_ = failClipAttempt(c, clip, job, errors.New("boom"))
	if !strings.Contains(clipPatchBody, `"status":"queued"`) {
		t.Fatalf("clip patch should requeue: %s", clipPatchBody)
	}
	if !strings.Contains(jobPatchBody, `"status":"queued"`) || !strings.Contains(jobPatchBody, `"available_at"`) {
		t.Fatalf("job patch should requeue with available_at: %s", jobPatchBody)
	}
}

func TestProcessClaimedClipJobReadyClipCompletesJob(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && strings.Contains(r.URL.RawQuery, "id=eq.c1"):
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`[{"id":"c1","status":"ready","clip_url":"https://x/c.mp4"}]`))
		case r.Method == http.MethodPatch && strings.Contains(r.URL.RawQuery, "clip_id=eq.c1"):
			w.WriteHeader(http.StatusNoContent)
		default:
			t.Errorf("unexpected request: %s %s", r.Method, r.URL)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()
	c := database.NewClient(srv.URL, "test-key")
	job := &database.ClipJob{ClipID: "c1", Status: "processing", Attempts: 1, MaxAttempts: 3}
	err := processClaimedClipJob(nil, c, job, func(string, ...any) {}, func(string, ...any) {})
	if err != nil {
		t.Fatalf("processClaimedClipJob: %v", err)
	}
}
