package main

import (
	"bytes"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"golang.org/x/net/webdav"
)

func TestCLIWebDAVCompactionKeepsLogsUntilMarker(t *testing.T) {
	ctx := t.Context()
	remote := t.TempDir()
	if err := run(ctx, io.Discard, []string{"folder-init", remote}); err != nil {
		t.Fatal(err)
	}
	var markerStatus atomic.Int32
	dav := &webdav.Handler{Prefix: "/dav/", FileSystem: webdav.Dir(remote), LockSystem: webdav.NewMemLS()}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if status := markerStatus.Load(); status != 0 && r.Method == "MOVE" && strings.HasSuffix(r.Header.Get("Destination"), ".snap") {
			w.WriteHeader(int(status))
			return
		}
		dav.ServeHTTP(w, r)
	}))
	defer server.Close()
	base := server.URL + "/dav/"
	dir, goCLI := listFixture(t)
	id := goCLI("add", "inbox", "Before")
	goCLI("webdav-exchange", base)
	goCLI("rename", id, "After WebDAV compaction")
	compact := []string{dir, "webdav-compact", base}
	if err := run(ctx, io.Discard, compact); err == nil || !strings.Contains(err.Error(), "all changes published") {
		t.Fatalf("expected refusal while dirty, got %v", err)
	}
	goCLI("webdav-exchange", base)
	logs, err := filepath.Glob(filepath.Join(remote, "lists", "log", "*.jsonl"))
	if err != nil || len(logs) != 2 {
		t.Fatalf("expected two covered logs: %v (%v)", logs, err)
	}
	for status, diagnostic := range map[int32]string{http.StatusInsufficientStorage: "507", http.StatusCreated: "could not verify published compaction object"} {
		markerStatus.Store(status)
		if err := run(ctx, io.Discard, compact); err == nil || !strings.Contains(err.Error(), diagnostic) {
			t.Fatalf("expected missing marker refusal for HTTP %d, got %v", status, err)
		}
		for _, log := range logs {
			if _, err := os.Stat(log); err != nil {
				t.Fatalf("log pruned before marker: %v", err)
			}
		}
	}
	name := filepath.Base(logs[1])
	snapshot := filepath.Join(remote, "lists", "snap", name)
	body, err := os.ReadFile(snapshot)
	if err != nil {
		t.Fatal(err)
	}
	markerStatus.Store(0)
	goCLI("webdav-compact", base)
	if got, err := os.ReadFile(snapshot); err != nil || !bytes.Equal(got, body) {
		t.Fatalf("retry changed the snapshot: %v", err)
	}
	for _, log := range logs {
		if _, err := os.Stat(log); !os.IsNotExist(err) {
			t.Fatalf("covered log still present: %s (%v)", log, err)
		}
	}
	if reader := os.Getenv("LISTS_RUST_READER"); reader != "" {
		legacy := t.TempDir()
		for _, args := range [][]string{{"webdav", base, ""}, {"sync"}, {"list"}} {
			cmd := exec.CommandContext(ctx, reader, append([]string{legacy}, args...)...)
			cmd.Env = append(cmd.Environ(), "LISTS_PASSWORD=")
			out, err := cmd.CombinedOutput()
			if err != nil || (args[0] == "list" && string(out) != "inbox\t\tAfter WebDAV compaction\n") {
				t.Fatalf("Rust %s: %q (%v)", args[0], out, err)
			}
		}
	}
}
