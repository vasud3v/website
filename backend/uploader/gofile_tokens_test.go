package uploader

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestGoFileTokenParsingAndRotation(t *testing.T) {
	t.Setenv("GOFILE_ACCOUNT_TOKENS", "aaa, bbb ,ccc")
	t.Setenv("GOFILE_ACCOUNT_TOKEN", "bbb")
	toks := GoFileTokens()
	if len(toks) != 3 || toks[0] != "aaa" || toks[1] != "bbb" || toks[2] != "ccc" {
		t.Fatalf("GoFileTokens() = %v, want [aaa bbb ccc]", toks)
	}
	if !GoFileTokenConfigured() {
		t.Fatal("GoFileTokenConfigured() must be true")
	}

	u := NewGoFileMasterUploader()
	seen := map[string]bool{}
	for i := 0; i < 6; i++ {
		tok, err := u.AccountToken()
		if err != nil {
			t.Fatalf("AccountToken: %v", err)
		}
		seen[tok] = true
	}
	for _, want := range toks {
		if !seen[want] {
			t.Fatalf("rotation never selected token %q (seen %v)", want, seen)
		}
	}
}

func TestGoFileSingleTokenEnv(t *testing.T) {
	t.Setenv("GOFILE_ACCOUNT_TOKENS", "")
	t.Setenv("GOFILE_ACCOUNT_TOKEN", "solo-token")
	toks := GoFileTokens()
	if len(toks) != 1 || toks[0] != "solo-token" {
		t.Fatalf("GoFileTokens() = %v", toks)
	}
}

// TestGoFilePlaybackUploadRotatesAccounts: the playback GoFile uploader (the
// link every video gets) must attach the configured account tokens and rotate
// across them, instead of uploading every file as an anonymous guest.
func TestGoFilePlaybackUploadRotatesAccounts(t *testing.T) {
	t.Setenv("GOFILE_ACCOUNT_TOKENS", "acct-a,acct-b,acct-c")
	t.Setenv("GOFILE_ACCOUNT_TOKEN", "")

	oldAPI, oldFmt := gofileAPIBase, gofileUploadURLFmt
	t.Cleanup(func() { gofileAPIBase, gofileUploadURLFmt = oldAPI, oldFmt })

	var gotAuth []string
	var gotCookie []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/servers"):
			_, _ = w.Write([]byte(`{"status":"ok","data":{"servers":[{"name":"` + "http://" + r.Host + `/uploadfile","zone":"eu"}]}}`))
		case strings.HasSuffix(r.URL.Path, "/uploadfile"):
			gotAuth = append(gotAuth, r.Header.Get("Authorization"))
			gotCookie = append(gotCookie, r.Header.Get("Cookie"))
			_, _ = w.Write([]byte(`{"status":"ok","data":{"downloadPage":"https://gofile.io/d/abc"}}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	gofileAPIBase = srv.URL
	gofileUploadURLFmt = "%s"

	dir := t.TempDir()
	path := filepath.Join(dir, "video.mp4")
	if err := os.WriteFile(path, []byte("payload"), 0o644); err != nil {
		t.Fatal(err)
	}

	u := NewGoFileUploader()
	for i := 0; i < 3; i++ {
		link, err := u.Upload(path)
		if err != nil {
			t.Fatalf("upload %d: %v", i, err)
		}
		if link != "https://gofile.io/d/abc" {
			t.Fatalf("link = %q", link)
		}
	}
	seen := map[string]bool{}
	for i, auth := range gotAuth {
		if !strings.HasPrefix(auth, "Bearer ") {
			t.Fatalf("upload %d had no bearer account token (Authorization=%q)", i, auth)
		}
		seen[strings.TrimPrefix(auth, "Bearer ")] = true
		if !strings.Contains(gotCookie[i], "accountToken="+strings.TrimPrefix(auth, "Bearer ")) {
			t.Errorf("upload %d missing accountToken cookie: %q", i, gotCookie[i])
		}
	}
	if len(seen) != 3 {
		t.Fatalf("3 consecutive playback uploads used %d distinct accounts (%v), want 3", len(seen), seen)
	}
}
