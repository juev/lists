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
	"testing"

	"golang.org/x/net/webdav"
)

func TestCLIWebDAVExchangesRegistersWithRust(t *testing.T) {
	reader := os.Getenv("LISTS_RUST_READER")
	if reader == "" {
		t.Skip("set LISTS_RUST_READER to the compiled Rust example")
	}
	ctx := t.Context()
	legacy, candidate, remote := t.TempDir(), filepath.Join(t.TempDir(), "fresh"), t.TempDir()
	dav := &webdav.Handler{Prefix: "/dav/", FileSystem: webdav.Dir(remote), LockSystem: webdav.NewMemLS()}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		u, p, ok := r.BasicAuth()
		if !ok || u != "fixture" || p != "fixture-only" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		dav.ServeHTTP(w, r)
	}))
	defer server.Close()
	base := server.URL + "/dav/"
	rust := func(args ...string) string {
		t.Helper()
		cmd := exec.Command(reader, append([]string{legacy}, args...)...)
		cmd.Env = append(cmd.Environ(), "LISTS_PASSWORD=fixture-only")
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("Rust %s: %v\n%s", args[0], err, out)
		}
		return string(out)
	}
	id := strings.TrimSpace(rust("add", "Rust over WebDAV"))
	rust("webdav", base, "fixture")
	rust("sync")
	if err := run(ctx, io.Discard, []string{candidate, "init"}); err != nil {
		t.Fatal(err)
	}
	args := []string{candidate, "webdav-exchange", base, "fixture"}
	t.Setenv("LISTS_PASSWORD", "invalid-fixture-password")
	if err := run(ctx, io.Discard, args); err == nil || !strings.Contains(err.Error(), "401") || strings.Contains(err.Error(), "invalid-fixture-password") {
		t.Fatalf("expected a redacted authentication refusal, got %v", err)
	}
	t.Setenv("LISTS_PASSWORD", "fixture-only")
	if err := run(ctx, io.Discard, args); err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	if err := run(ctx, &out, []string{candidate, "list"}); err != nil || out.String() != "inbox\t\tRust over WebDAV\n" {
		t.Fatalf("Go pull: %q %v", &out, err)
	}
	if err := run(ctx, io.Discard, []string{candidate, "rename", id, "Go over WebDAV"}); err != nil {
		t.Fatal(err)
	}
	if err := run(ctx, io.Discard, args); err != nil {
		t.Fatal(err)
	}
	if got := rust("sync"); !strings.Contains(got, "pulled: 1, pushed: 0") {
		t.Fatalf("Rust did not pull exactly one register: %s", got)
	}
	if got := rust("list"); got != "inbox\t\tGo over WebDAV\n" {
		t.Fatalf("Rust view disagrees: %s", got)
	}
}
