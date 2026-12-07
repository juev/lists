package webdav

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/net/webdav"
)

func TestPublishKeepsImmutableContentOnCollision(t *testing.T) {
	root := t.TempDir()
	server := httptest.NewServer(&webdav.Handler{FileSystem: webdav.Dir(root), LockSystem: webdav.NewMemLS()})
	defer server.Close()
	s, err := Open(t.Context(), server.URL, "", "")
	if err != nil {
		t.Fatal(err)
	}
	const name = "lists/log/fixture.jsonl"
	body := []byte("first publication")
	for range 2 {
		if err := s.Publish(name, body); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.Publish(name, []byte("different bytes")); err == nil {
		t.Fatal("publication replaced existing content")
	}
	if got, err := os.ReadFile(filepath.Join(root, name)); err != nil || !bytes.Equal(got, body) {
		t.Fatalf("immutable remote file differs: %q, %v", got, err)
	}
	if entries, err := os.ReadDir(filepath.Join(root, "lists", "log")); err != nil || len(entries) != 1 {
		t.Fatalf("unexpected staging files: %v %v", entries, err)
	}
}

func TestWebDAVDoesNotFollowRedirectsWithCredentials(t *testing.T) {
	redirected := make(chan struct{}, 1)
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		redirected <- struct{}{}
		w.WriteHeader(http.StatusOK)
	}))
	defer target.Close()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target.URL, http.StatusFound)
	}))
	defer server.Close()
	s, err := Open(t.Context(), server.URL, "fixture", "not-a-secret")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Get("lists/vault.json"); err == nil || !strings.Contains(err.Error(), "302") {
		t.Fatalf("expected redirect refusal, got %v", err)
	}
	select {
	case <-redirected:
		t.Fatal("the client followed the redirect")
	default:
	}
	if _, err := Open(t.Context(), "http://example.com/dav/", "fixture", "not-a-secret"); err == nil {
		t.Fatal("allowed Basic authentication over external HTTP")
	}
}
