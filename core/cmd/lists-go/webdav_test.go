package main

import (
	"bytes"
	"crypto/sha256"
	"fmt"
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

func TestCLIWebDAVAttachmentsExchangeWithRust(t *testing.T) {
	reader := os.Getenv("LISTS_RUST_READER")
	if reader == "" {
		t.Skip("set LISTS_RUST_READER to the compiled Rust example")
	}
	ctx := t.Context()
	legacy, remote := t.TempDir(), t.TempDir()
	server := httptest.NewServer(&webdav.Handler{Prefix: "/dav/", FileSystem: webdav.Dir(remote), LockSystem: webdav.NewMemLS()})
	defer server.Close()
	base := server.URL + "/dav/"
	rust := func(args ...string) string {
		t.Helper()
		cmd := exec.CommandContext(ctx, reader, append([]string{legacy}, args...)...)
		cmd.Env = append(cmd.Environ(), "LISTS_PASSWORD=")
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("Rust %v: %v\n%s", args, err, out)
		}
		return strings.TrimSpace(string(out))
	}
	fixture := func(name, text string) string {
		t.Helper()
		file := filepath.Join(t.TempDir(), name)
		if err := os.WriteFile(file, []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
		return file
	}
	task := rust("add", "Files over WebDAV")
	const rustText, goText = "Rust attachment bytes\x00", "Go attachment bytes\xff"
	fromRust := rust("attach", task, fixture("rust.txt", rustText))
	rust("webdav", base, "")
	rust("sync")
	goDir, goCLI := listFixture(t)
	goCLI("webdav-exchange", base)
	hash := fmt.Sprintf("%x", sha256.Sum256([]byte(rustText)))
	remoteFile := filepath.Join(remote, "lists", "blobs", hash[:2], hash)
	if data, err := os.ReadFile(remoteFile); err != nil || string(data) != rustText {
		t.Fatalf("Rust did not upload the fixture: %q, %v", data, err)
	}
	if err := os.Remove(remoteFile); err != nil {
		t.Fatal(err)
	}
	if got := goCLI("webdav-attachments", base); got != "uploaded: 0, downloaded: 0, waiting: 1" {
		t.Fatalf("missing blob: %s", got)
	}
	if err := os.WriteFile(remoteFile, []byte("bad"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := run(ctx, io.Discard, []string{goDir, "webdav-attachments", base}); err == nil || !strings.Contains(err.Error(), "digest") {
		t.Fatalf("corrupt blob was not rejected: %v", err)
	}
	if _, err := os.Stat(filepath.Join(goDir, "blobs", hash)); !os.IsNotExist(err) {
		t.Fatalf("bad content reached the local blob path: %v", err)
	}
	if err := os.WriteFile(remoteFile, []byte(rustText), 0600); err != nil {
		t.Fatal(err)
	}
	if got := goCLI("webdav-attachments", base); got != "uploaded: 0, downloaded: 1, waiting: 0" {
		t.Fatalf("Go pull: %s", got)
	}
	var out bytes.Buffer
	if err := run(ctx, &out, []string{goDir, "file", task, fromRust}); err != nil || out.String() != rustText {
		t.Fatalf("Go bytes: %q (%v)", &out, err)
	}
	fromGo := goCLI("attach", task, fixture("go.txt", goText))
	goCLI("webdav-exchange", base)
	goHash := fmt.Sprintf("%x", sha256.Sum256([]byte(goText)))
	dest := filepath.Join(remote, "lists", "blobs", goHash[:2], goHash)
	if err := os.MkdirAll(filepath.Dir(dest), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dest, []byte("foreign bytes"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := run(ctx, io.Discard, []string{goDir, "webdav-attachments", base}); err == nil || !strings.Contains(err.Error(), "digest") {
		t.Fatalf("upload collision was not rejected: %v", err)
	}
	if raw, err := os.ReadFile(dest); err != nil || string(raw) != "foreign bytes" {
		t.Fatalf("upload replaced the remote object: %q (%v)", raw, err)
	}
	if parts, err := filepath.Glob(filepath.Join(filepath.Dir(dest), "*.part")); err != nil || len(parts) != 0 {
		t.Fatalf("temporary WebDAV objects left after collision: %v (%v)", parts, err)
	}
	if err := os.Remove(dest); err != nil {
		t.Fatal(err)
	}
	if got := goCLI("webdav-attachments", base); got != "uploaded: 1, downloaded: 0, waiting: 0" {
		t.Fatalf("Go push: %s", got)
	}
	if got := goCLI("webdav-attachments", base); got != "uploaded: 0, downloaded: 0, waiting: 0" {
		t.Fatalf("Go retry: %s", got)
	}
	rust("sync")
	for line := range strings.SplitSeq(rust("files", task), "\n") {
		fields := strings.Split(line, "	")
		if len(fields) == 3 && fields[0] == fromGo && fields[1] == "go.txt" {
			if data, err := os.ReadFile(fields[2]); err != nil || string(data) != goText {
				t.Fatalf("Rust bytes: %q (%v)", data, err)
			}
			return
		}
	}
	t.Fatal("Rust did not read the uploaded attachment metadata")
}
