package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestStandaloneManualSyncWhilePushListingStalls(t *testing.T) {
	cli := importOracle(t)
	dav := os.Getenv("LISTS_RUST_WEBDAV")
	if dav == "" {
		t.Skip("set LISTS_RUST_WEBDAV to the compiled Rust WebDAV example")
	}
	goWeb := buildStandaloneGoWeb(t)
	remote := t.TempDir()
	if err := os.Mkdir(filepath.Join(remote, "collection"), 0700); err != nil {
		t.Fatal(err)
	}
	upstream := startRustWebDAV(t, dav, remote)
	stalled := make(chan context.Context, 1)
	release := make(chan struct{})
	defer close(release)
	var first sync.Once
	var blockPushListing atomic.Bool
	forward := &httputil.ReverseProxy{Rewrite: func(req *httputil.ProxyRequest) {
		req.SetURL(upstream)
	}}
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if blockPushListing.Load() && r.Method == "PROPFIND" && strings.TrimSuffix(r.URL.Path, "/") == "/collection/lists/push" {
			first.Do(func() { stalled <- r.Context() })
			select {
			case <-release:
				w.WriteHeader(http.StatusServiceUnavailable)
			case <-r.Context().Done():
			}
			return
		}
		forward.ServeHTTP(w, r)
	}))
	t.Cleanup(proxy.Close)

	ntfy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/x-ndjson")
		_, _ = w.Write([]byte("{\"event\":\"open\"}\n"))
		w.(http.Flusher).Flush()
		select {
		case <-release:
		case <-r.Context().Done():
		}
	}))
	t.Cleanup(ntfy.Close)

	rust := standaloneSyncRust(t, cli, "secret", "")
	goDir, rustDir := t.TempDir(), t.TempDir()
	rust(rustDir, "webdav", upstream.String()+"/collection/", "user")
	address := proxy.URL + "/collection/"
	rust(goDir, "webdav", address, "user")
	rust(goDir, "add", "Initialize the shared collection")
	rust(goDir, "sync")
	blockPushListing.Store(true)
	process := startWebProcess(t, goWeb, goDir, map[string]string{
		"LISTS_SYNC": "webdav", "LISTS_SYNC_URL": address,
		"LISTS_SYNC_USER": "user", "LISTS_SYNC_PASSWORD": "secret",
		"LISTS_PUSH_SERVER": ntfy.URL,
	})
	peer := nudgeInteropPeer{process.base, webLogin(t, t.Context(), process.base, goDir)}

	var listing context.Context
	select {
	case listing = <-stalled:
	case <-time.After(5 * time.Second):
		t.Fatal("startup did not reach the blocked WebDAV push listing")
	}

	// Each manual pass must pull a task created after the previous pass. No
	// request can stand in for the second exchange by reusing its report.
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	for _, title := range []string{"First task during the push stall", "Second task during the push stall"} {
		id := strings.TrimSpace(rust(rustDir, "add", title))
		rust(rustDir, "sync")
		status, body := webCall(t, ctx, peer.base, http.MethodPost, "/api/call", peer.session, "", `{"op":"sync"}`)
		var report struct{ Pulled int }
		if err := json.Unmarshal(body, &report); status != http.StatusOK || err != nil || report.Pulled == 0 {
			t.Fatalf("manual sync of %q while push listing was blocked: HTTP %d: %s (%v)", title, status, body, err)
		}
		if !peer.hasTask(t, ctx, id, title) {
			t.Fatalf("manual sync did not pull %q", title)
		}
		if listing.Err() != nil {
			t.Fatal("WebDAV push listing ended before the manual syncs finished")
		}
	}
	if err := process.stop(); err != nil {
		t.Fatal(err)
	}
}
