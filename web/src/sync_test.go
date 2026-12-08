package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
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
	t.Run("plaintext", func(t *testing.T) { testWebSync(t, "webdav", false) })
	t.Run("sealed-webdav", func(t *testing.T) { testWebSync(t, "webdav", true) })
	t.Run("sealed-folder", func(t *testing.T) { testWebSync(t, "folder", true) })
}

func testWebSync(t *testing.T, transport string, sealed bool) {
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
	phrase := ""
	if sealed {
		phrase = rand.Text()
	}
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
		cmd.Env = append(cmd.Environ(), "LISTS_PASSWORD="+password, "LISTS_SYNC_PASSPHRASE="+phrase)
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
	failure := "WebDAV synchronization failed"
	if transport == "folder" {
		rust("folder", remote)
		failure = "folder synchronization failed"
	} else {
		rust("webdav", address, "fixture")
	}
	rust("sync")
	if sealed {
		rust("encrypt-storage")
	}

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
		"LISTS_GO_PREVIEW_WRITE=1", "LISTS_WEB_PASSWORD="+password, "LISTS_OIDC_ISSUER=", "LISTS_SYNC="+transport,
		"LISTS_SYNC_PATH="+remote, "LISTS_SYNC_URL="+address, "LISTS_SYNC_USER=fixture", "LISTS_SYNC_PASSWORD="+password, "LISTS_SYNC_PASSPHRASE="+phrase)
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
	vault := filepath.Join(remote, "lists", "vault.json")
	var vaultData []byte
	if transport == "folder" {
		vaultData, err = os.ReadFile(vault)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(vault, vault+".held"); err != nil {
			t.Fatal(err)
		}
	}
	refused.Store(true)
	if code, body := request("/api/call", `{"op":"setTitle","id":"`+id+`","value":"Go WebDAV task"}`); code != 200 {
		t.Fatalf("rename: %d %s", code, body)
	}
	const goBlob = "Go attachment sent back to Rust"
	code, body := request("/api/upload?task="+id+"&name=go.txt", goBlob)
	var uploaded struct{ ID string }
	if code != 200 || json.Unmarshal([]byte(body), &uploaded) != nil || uploaded.ID == "" {
		t.Fatalf("Go upload: HTTP %d", code)
	}
	if code, body := request("/api/call", `{"op":"sync"}`); code != 502 || !strings.Contains(body, failure) || strings.Contains(body, address) || strings.Contains(body, remote) || strings.Contains(body, password) || sealed && strings.Contains(body, phrase) {
		t.Fatalf("manual sync did not redact the remote refusal: %d", code)
	}
	await("/api/overview", `"lastError":"`+failure+`"`)
	if transport == "folder" {
		if err := os.Rename(vault+".held", vault); err != nil {
			t.Fatal(err)
		}
	}
	refused.Store(false)
	if code, body := request("/api/call", `{"op":"sync"}`); code != 200 || !strings.Contains(body, `"pushed":`) {
		t.Fatalf("manual retry: %d %s", code, body)
	}
	await("/api/overview", `"lastError":null`)
	rust("sync")
	if got := rust("list"); got != "inbox		Go WebDAV task" {
		t.Fatalf("Rust did not read the Go rename: %q", got)
	}
	_, files, _ := strings.Cut(rust("files", id), uploaded.ID+"	go.txt	")
	blobPath, _, _ := strings.Cut(files, "\n")
	if content, err := os.ReadFile(blobPath); err != nil || string(content) != goBlob {
		t.Fatal("Rust did not download the Go attachment bytes")
	}
	if sealed {
		logs, err := filepath.Glob(filepath.Join(remote, "lists", "log", "*.jsonl"))
		if err != nil || len(logs) == 0 {
			t.Fatalf("expected a sealed log after the Go rename: %d (%v)", len(logs), err)
		}
		for _, name := range logs {
			body, err := os.ReadFile(name)
			if err != nil || !strings.HasPrefix(string(body), "LSE1") || strings.Contains(string(body), "Go WebDAV task") {
				t.Fatal("a published log is not sealed")
			}
		}
	}
	if transport == "folder" {
		if current, err := os.ReadFile(vault); err != nil || string(current) != string(vaultData) {
			t.Fatal("the worker rewrote the vault header")
		}
	}
}
