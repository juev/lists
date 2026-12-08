package main

import (
	"context"
	"crypto/rand"
	"io"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/net/webdav"
)

func TestWebDAVSync(t *testing.T) {
	if os.Getenv("LISTS_TEST_WEBDAV_CHILD") == "1" {
		t.Fatal(serve(os.Getenv("LISTS_WEB_LISTEN")))
	}
	reader := os.Getenv("LISTS_RUST_READER")
	if reader == "" {
		t.Skip("set LISTS_RUST_READER to the compiled Rust example")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	remote, rustDir, goDir := t.TempDir(), t.TempDir(), t.TempDir()
	if err := os.Chmod(goDir, 0700); err != nil {
		t.Fatal(err)
	}
	var refused atomic.Bool
	password := rand.Text()
	dav := &webdav.Handler{Prefix: "/dav/", FileSystem: webdav.Dir(remote), LockSystem: webdav.NewMemLS()}
	davServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		u, p, ok := r.BasicAuth()
		if refused.Load() || !ok || u != "fixture" || p != password {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		dav.ServeHTTP(w, r)
	}))
	defer davServer.Close()
	address := davServer.URL + "/dav/"
	rust := func(args ...string) string {
		t.Helper()
		cmd := exec.CommandContext(ctx, reader, append([]string{rustDir}, args...)...)
		cmd.Env = append(cmd.Environ(), "LISTS_PASSWORD="+password, "LISTS_SYNC_PASSPHRASE=")
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("Rust %s: %v: %s", args[0], err, out)
		}
		return strings.TrimSpace(string(out))
	}
	id := rust("add", "Rust WebDAV task")
	fixture := filepath.Join(t.TempDir(), "peer.txt")
	if err := os.WriteFile(fixture, []byte("Rust WebDAV attachment"), 0600); err != nil {
		t.Fatal(err)
	}
	file := rust("attach", id, fixture)
	rust("webdav", address, "fixture")
	rust("sync")

	reservation, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := reservation.Addr().String()
	if err := reservation.Close(); err != nil {
		t.Fatal(err)
	}
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestWebDAVSync$")
	cmd.Env = append(cmd.Environ(), "LISTS_TEST_WEBDAV_CHILD=1", "LISTS_WEB_LISTEN="+addr, "LISTS_GO_PREVIEW_DATA="+goDir,
		"LISTS_GO_PREVIEW_WRITE=1", "LISTS_WEB_PASSWORD="+password, "LISTS_OIDC_ISSUER=", "LISTS_SYNC=webdav",
		"LISTS_SYNC_URL="+address, "LISTS_SYNC_USER=fixture", "LISTS_SYNC_PASSWORD="+password, "LISTS_SYNC_PASSPHRASE=")
	// Keep subprocess output available only after Wait joins its output reader.
	var output strings.Builder
	cmd.Stdout, cmd.Stderr = &output, &output
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait(); close(done) }()
	defer func() { cancel(); <-done }()
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	client := &http.Client{Jar: jar, Timeout: 2 * time.Second}
	request := func(path, payload string) (int, string) {
		t.Helper()
		method := http.MethodGet
		if payload != "" {
			method = http.MethodPost
		}
		r, err := http.NewRequestWithContext(ctx, method, "http://"+addr+path, strings.NewReader(payload))
		if err != nil {
			t.Fatal(err)
		}
		r.Header.Set("X-Lists", "1")
		r.Header.Set("Content-Type", "application/json")
		resp, err := client.Do(r)
		if err != nil {
			return 0, ""
		}
		defer resp.Body.Close()
		body, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatal(err)
		}
		return resp.StatusCode, string(body)
	}
	await := func(path string, want string) {
		t.Helper()
		deadline := time.NewTimer(8 * time.Second)
		defer deadline.Stop()
		ticker := time.NewTicker(25 * time.Millisecond)
		defer ticker.Stop()
		for {
			if code, body := request(path, ""); code == 200 && strings.Contains(body, want) {
				return
			}
			select {
			case err := <-done:
				t.Fatalf("WebDAV preview exited: %v: %s", err, &output)
			case <-deadline.C:
				t.Fatalf("did not observe %q at %s", want, path)
			case <-ticker.C:
			}
		}
	}
	await("/healthz", "ok")
	if code, body := request("/api/login", `{"password":"`+password+`"}`); code != 200 {
		t.Fatalf("login: %d %s", code, body)
	}
	await("/api/tasks?scope=inbox", "Rust WebDAV task")
	await("/api/file?task="+id+"&id="+file, "Rust WebDAV attachment")
	refused.Store(true)
	if code, body := request("/api/call", `{"op":"setTitle","id":"`+id+`","value":"Go WebDAV task"}`); code != 200 {
		t.Fatalf("rename: %d %s", code, body)
	}
	if code, body := request("/api/call", `{"op":"sync"}`); code != 502 || !strings.Contains(body, "WebDAV synchronization failed") || strings.Contains(body, address) || strings.Contains(body, password) {
		t.Fatalf("manual sync did not redact the WebDAV refusal: %d", code)
	}
	await("/api/overview", `"lastError":"WebDAV synchronization failed"`)
	refused.Store(false)
	if code, body := request("/api/call", `{"op":"sync"}`); code != 200 || !strings.Contains(body, `"pushed":`) {
		t.Fatalf("manual retry: %d %s", code, body)
	}
	await("/api/overview", `"lastError":null`)
	rust("sync")
	if got := rust("list"); got != "inbox\t\tGo WebDAV task" {
		t.Fatalf("Rust did not read the Go rename: %q", got)
	}
}
