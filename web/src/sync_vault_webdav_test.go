package main

import (
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

func TestWebDAVFirstJoinAdoptsConcurrentVault(t *testing.T) {
	dav := os.Getenv("LISTS_RUST_WEBDAV")
	if dav == "" {
		t.Skip("set LISTS_RUST_WEBDAV to the compiled Rust WebDAV example")
	}
	root := t.TempDir()
	const collection = "/vault/"
	const current = collection + "lists/vault.json"
	const marker = collection + "lists/v1/vault.json"
	const winner = "2028275c-19d6-4b6a-8926-390a2da2cbc7"
	headers := []struct{ path, body string }{
		{current, `{"format":2,"vault":"` + winner + `"}` + "\n"},
		{marker, `{"format":3,"vault":"` + winner + `"}` + "\n"},
	}
	if err := os.MkdirAll(filepath.Join(root, collection, "lists", "v1"), 0700); err != nil {
		t.Fatal(err)
	}
	upstream := startRustWebDAV(t, dav, root)
	var listedCurrent, listedLegacy, competingWrite atomic.Bool
	var putStatus atomic.Int32
	proxy := &httputil.ReverseProxy{
		Rewrite: func(req *httputil.ProxyRequest) { req.SetURL(upstream) },
		ModifyResponse: func(response *http.Response) error {
			request := response.Request
			switch {
			case request.Method == "PROPFIND" && request.Header.Get("Depth") == "1" &&
				response.StatusCode == http.StatusMultiStatus:
				switch request.URL.Path {
				case collection + "lists/":
					listedCurrent.Store(true)
				case collection + "lists/v1/":
					listedLegacy.Store(true)
				}
			case request.Method == http.MethodPut && request.URL.Path == current:
				putStatus.Store(int32(response.StatusCode))
			}
			return nil
		},
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPut && r.URL.Path == current && competingWrite.CompareAndSwap(false, true) {
			if !listedCurrent.Load() || !listedLegacy.Load() {
				t.Error("Go tried to create the vault before listing both namespaces")
			}
			if got := r.Header.Get("If-None-Match"); got != "*" {
				t.Errorf("initial PUT has If-None-Match %q, want *", got)
			}
			// Publish a competing vault after Go checked the empty collection,
			// but before the Rust DAV server checks the PUT precondition.
			for _, header := range headers {
				if err := os.WriteFile(filepath.Join(root, header.path), []byte(header.body), 0600); err != nil {
					t.Errorf("publish competing vault at %s: %v", header.path, err)
					w.WriteHeader(http.StatusInternalServerError)
					return
				}
			}
		}
		proxy.ServeHTTP(w, r)
	}))
	defer server.Close()

	db := testWebSyncDB(t)
	ctx := t.Context()
	config := testWebSyncConfig(t, map[string]string{
		"LISTS_SYNC": "webdav", "LISTS_SYNC_URL": server.URL + collection,
		"LISTS_SYNC_USER": "user", "LISTS_SYNC_PASSWORD": "secret",
	})
	if err := config.prepare(ctx, db); err != nil {
		t.Fatal(err)
	}
	if candidate := syncMergeText(t, db, `SELECT value FROM meta WHERE key='go_file_join'`); candidate == "" || candidate == winner {
		t.Fatalf("want a different initial candidate vault ID, got %q", candidate)
	}
	runtime := newWebSyncRuntime(ctx, db, nil, config, 0)
	if _, err := runtime.exchangeFields(ctx, time.Now()); err != nil {
		t.Fatalf("first field sync after losing the create race: %v", err)
	}
	if status := putStatus.Load(); status != http.StatusPreconditionFailed {
		t.Fatalf("Rust DAV response to Go's conditional PUT: HTTP %d, want 412", status)
	}
	if got := syncMergeText(t, db, `SELECT value FROM meta WHERE key='go_webdav_vault'`); got != winner {
		t.Fatalf("Go bound vault %q, want competing vault %q", got, winner)
	}
	for _, header := range headers {
		if got := string(folderTestRead(t, filepath.Join(root, header.path))); got != header.body {
			t.Errorf("%s changed from %q to %q", header.path, header.body, got)
		}
	}
}
