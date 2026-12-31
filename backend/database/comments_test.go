package database

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestGetCommentsByRecordingQuery(t *testing.T) {
	var gotPath string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.RequestURI()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`[{"id":1,"recording_id":"r1","author":"a","content":"1:23","deleted":false},{"id":2,"recording_id":"r1","author":"b","content":"reply","deleted":true}]`))
	}))
	defer srv.Close()
	c := NewClient(srv.URL, "test-key")
	comments, err := c.GetCommentsByRecording("r 1")
	if err != nil {
		t.Fatalf("GetCommentsByRecording: %v", err)
	}
	if len(comments) != 2 || comments[0].Content != "1:23" || !comments[1].Deleted {
		t.Fatalf("unexpected comments: %+v", comments)
	}
	for _, want := range []string{
		"/rest/v1/comments?recording_id=eq.r+1",
		"select=id,recording_id,parent_id,author,content,deleted,created_at",
		"order=created_at.asc",
	} {
		if !strings.Contains(gotPath, want) {
			t.Fatalf("comments path %q missing %q", gotPath, want)
		}
	}
}

func TestGetCommentLikeCountsRPCAndFallback(t *testing.T) {
	rpcCalls := 0
	fallbackCalled := false
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/rest/v1/rpc/get_comment_like_stats":
			rpcCalls++
			body, _ := io.ReadAll(r.Body)
			if rpcCalls == 1 {
				if !strings.Contains(string(body), `"p_comment_ids":[1,2]`) {
					t.Errorf("unexpected rpc body: %s", body)
				}
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`[{"comment_id":1,"like_count":4},{"comment_id":2,"like_count":0}]`))
				return
			}
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"code":"PGRST202","message":"Could not find the function public.get_comment_like_stats"}`))
		case r.Method == http.MethodGet && r.URL.Path == "/rest/v1/comment_likes":
			fallbackCalled = true
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`[{"comment_id":1},{"comment_id":1},{"comment_id":2}]`))
		default:
			t.Errorf("unexpected request: %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()
	c := NewClient(srv.URL, "test-key")

	counts, err := c.GetCommentLikeCounts([]int64{1, 2, 1, 0})
	if err != nil {
		t.Fatalf("GetCommentLikeCounts rpc: %v", err)
	}
	if counts[1] != 4 || counts[2] != 0 {
		t.Fatalf("unexpected counts: %+v", counts)
	}

	counts, err = c.GetCommentLikeCounts([]int64{1, 2})
	if err != nil {
		t.Fatalf("GetCommentLikeCounts fallback: %v", err)
	}
	if !fallbackCalled || counts[1] != 2 || counts[2] != 1 {
		t.Fatalf("unexpected fallback counts: %+v fallbackCalled=%v", counts, fallbackCalled)
	}
}
