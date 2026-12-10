package main

import (
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestWebDAVFirstJoinStorageGuards(t *testing.T) {
	dav := os.Getenv("LISTS_RUST_WEBDAV")
	if dav == "" {
		t.Skip("set LISTS_RUST_WEBDAV to the compiled Rust WebDAV example")
	}
	for _, test := range []struct {
		name                string
		ignoresPrecondition bool
		safeMove            bool
		legacyFile          bool
	}{
		{name: "ignores conditional PUT and MOVE", ignoresPrecondition: true},
		{name: "falls back to conditional MOVE", ignoresPrecondition: true, safeMove: true},
		{name: "legacy root is a file", legacyFile: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			root := t.TempDir()
			legacyRoot := filepath.Join(root, "lists", "v1")
			const legacyData = "pre-existing data"
			if err := os.Mkdir(filepath.Dir(legacyRoot), 0700); err != nil {
				t.Fatal(err)
			}
			if test.legacyFile {
				if err := os.WriteFile(legacyRoot, []byte(legacyData), 0600); err != nil {
					t.Fatal(err)
				}
			}
			upstream := startRustWebDAV(t, dav, root)
			proxy := &httputil.ReverseProxy{Rewrite: func(req *httputil.ProxyRequest) {
				req.SetURL(upstream)
				if test.ignoresPrecondition && req.In.Method == http.MethodPut {
					req.Out.Header.Del("If-None-Match")
				}
			}}
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				target := r.URL.Path
				conditionalMove := r.Method == "MOVE" && r.Header.Get("Overwrite") == "F"
				if r.Method == "MOVE" {
					destination, err := r.URL.Parse(r.Header.Get("Destination"))
					if err != nil {
						t.Errorf("invalid MOVE destination: %v", err)
						w.WriteHeader(http.StatusBadRequest)
						return
					}
					target = destination.Path
				}
				if (r.Method == http.MethodPut || r.Method == "MOVE") &&
					(target == "/"+plainVaultPath || target == "/"+legacyVaultPath) &&
					!(test.safeMove && conditionalMove) {
					t.Errorf("unexpected vault header write: %s %s", r.Method, target)
				}
				if test.safeMove && conditionalMove {
					if _, err := os.Lstat(filepath.Join(root, target)); err == nil {
						w.WriteHeader(http.StatusPreconditionFailed)
						return
					}
				}
				if test.legacyFile && r.Method == "MKCOL" && r.URL.Path == "/lists/v1/" {
					// The Rust fixture assumes a failed directory check means this name is free.
					w.WriteHeader(http.StatusMethodNotAllowed)
					return
				}
				proxy.ServeHTTP(w, r)
			}))
			defer server.Close()

			ctx := t.Context()
			db := testWebSyncDB(t)
			config := testWebSyncConfig(t, map[string]string{
				"LISTS_SYNC": "webdav", "LISTS_SYNC_URL": server.URL,
				"LISTS_SYNC_USER": "user", "LISTS_SYNC_PASSWORD": "secret",
			})
			if err := config.prepare(ctx, db); err != nil {
				t.Fatal(err)
			}
			runtime := newWebSyncRuntime(ctx, db, nil, config, 0)
			_, err := runtime.exchangeFields(ctx, time.Now())
			if test.safeMove {
				if err != nil {
					t.Fatalf("first field pass with conditional MOVE: %v", err)
				}
				id := syncMergeText(t, db, `SELECT value FROM meta WHERE key='go_webdav_vault'`)
				folder := folderSyncFiles{openFolderTestRoot(t, root)}
				if got, err := readPlainVault(folder); err != nil || got != id {
					t.Errorf("current vault: got %q, %v; want bound ID %q", got, err, id)
				}
				if marker, err := readFileVaultHeader(folder, legacyVaultPath); err != nil ||
					marker != (fileVaultHeader{movedVault, id}) {
					t.Errorf("legacy marker: got %+v, %v; want format %d and bound ID %q", marker, err, movedVault, id)
				}
				return
			}
			if err == nil {
				t.Error("first field pass accepted unsafe storage")
			}

			headers := []string{plainVaultPath}
			if test.legacyFile {
				if got := string(folderTestRead(t, legacyRoot)); got != legacyData {
					t.Errorf("legacy file changed to %q", got)
				}
			} else {
				headers = append(headers, legacyVaultPath)
			}
			for _, name := range headers {
				if _, err := os.Lstat(filepath.Join(root, name)); !os.IsNotExist(err) {
					t.Errorf("%s must remain absent, stat error: %v", name, err)
				}
			}
		})
	}
}
