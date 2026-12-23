package uploader

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

// TestIsHostDeadIgnoresCompleteUpload500: VikingFile's complete-upload can
// return a transient 500 after the bytes landed. isHostDead must not classify
// that as a permanently dead host (which disabled it for the whole run), while
// a 500 from a token endpoint still counts as dead.
func TestIsHostDeadIgnoresCompleteUpload500(t *testing.T) {
	transient := errors.New(`complete-upload failed with status 500: {"title":"An error occurred"}`)
	if isHostDead(transient) {
		t.Fatal("complete-upload status 500 must not be classified as a dead host")
	}
	deadToken := errors.New("get token failed with status 500")
	if !isHostDead(deadToken) {
		t.Fatal("token endpoint status 500 should still count as a dead host")
	}
}

// TestYukisbox413IsPerFileSkip: Cloudflare's 413 above the 100 MB body cap is a
// per-file constraint. It must not feed the probation failure streak or arm the
// host-wide backoff, and callers must recognise it as a per-file skip.
func TestYukisbox413IsPerFileSkip(t *testing.T) {
	oldBase := yukisboxBase
	t.Cleanup(func() { yukisboxBase = oldBase })
	t.Setenv("YUKISBOX_USERHASH", "")
	clearTimedDisablesForTest()
	resetProbationForTest()
	t.Cleanup(func() { clearTimedDisablesForTest(); resetProbationForTest(); yukisboxObservedCap.Store(0) })

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusRequestEntityTooLarge)
		fmt.Fprint(w, "<html><head><title>413 Payload Too Large</title></head><body>cloudflare</body></html>")
	}))
	defer srv.Close()
	yukisboxBase = srv.URL

	path := filepath.Join(t.TempDir(), "clip.mp4")
	if err := os.WriteFile(path, []byte("small-payload"), 0o644); err != nil {
		t.Fatal(err)
	}
	_, err := NewYukisboxUploader().UploadWithProgress(path, nil)
	if err == nil {
		t.Fatal("expected the 413 to fail the upload")
	}
	if !IsPerFileSkipError(err) {
		t.Fatalf("413 must be a per-file skip error, got %v", err)
	}
	if isHostTimedOut(YukisboxHost) {
		t.Fatal("413 must not arm the Yukisbox probation backoff")
	}
	if got := ProbationFailureStreak(YukisboxHost); got != 0 {
		t.Fatalf("probation failure streak = %d, want 0 after a per-file 413", got)
	}
	// The 413 also records an observed cap so a similarly sized file is
	// skipped before wasting another upload attempt.
	if lim := yukisboxEffectiveMax(); lim >= int64(len("small-payload")) {
		t.Fatalf("observed cap after 413 = %d, want below the rejected size", lim)
	}
	yukisboxObservedCap.Store(0)
}

// TestFileHostProcessingThrottleBacksOffWithoutFailureStreak: FileHost's HTTP
// 429 "N of your videos are still being processed" is an account queue
// throttle. It must back the host off fleet-wide for a while, not count toward
// the consecutive-failure disable and not be retried for every file.
func TestFileHostProcessingThrottleBacksOffWithoutFailureStreak(t *testing.T) {
	clearTimedDisablesForTest()
	defer clearTimedDisablesForTest()

	calls := 0
	u := &MultiHostUploader{
		log: &nilLogger{},
		hosts: map[string]uploaderFunc{
			"FileHost": func(_ string, _ ProgressFunc) (string, error) {
				calls++
				return "", errors.New(`chunked upload: start chunked upload failed with status 429: 6 of your videos are still being processed. New uploads start by themselves when fewer than 5 are.`)
			},
		},
	}

	res := u.UploadSelected("clip.mp4", []string{"FileHost"})
	if len(res) != 1 || res[0].Error == nil {
		t.Fatalf("expected a failure result, got %#v", res)
	}
	if !isHostTimedOut("FileHost") {
		t.Fatal("processing throttle must arm a timed FileHost backoff")
	}

	// The next file must skip the host entirely instead of hitting the 429 again.
	if got := u.UploadSelected("clip2.mp4", []string{"FileHost"}); len(got) != 0 {
		t.Fatalf("backed-off FileHost should be skipped, got %d result(s)", len(got))
	}
	if calls != 1 {
		t.Fatalf("upload function called %d times, want 1", calls)
	}
}
