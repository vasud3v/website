package uploader

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestBuzzheavierUploader(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPut {
			t.Fatalf("expected PUT, got %s", r.Method)
		}
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"code":201,"data":{"id":"abc123xyz"}}`))
	}))
	defer srv.Close()

	tmp := filepath.Join(t.TempDir(), "clip.highlight.mp4")
	if err := os.WriteFile(tmp, []byte("fake mp4 bytes"), 0644); err != nil {
		t.Fatal(err)
	}
	u := &BuzzheavierUploader{Client: srv.Client(), BaseURL: srv.URL}
	link, err := u.Upload(tmp)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if link != "https://buzzheavier.com/abc123xyz" {
		t.Fatalf("unexpected link: %s", link)
	}
}
