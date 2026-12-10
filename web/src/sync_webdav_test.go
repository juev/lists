package main

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestExchangePlainWebDAVRegistersWithRust(t *testing.T) {
	cli, dav := os.Getenv("LISTS_RUST_READER"), os.Getenv("LISTS_RUST_WEBDAV")
	if cli == "" || dav == "" {
		t.Skip("set LISTS_RUST_READER and LISTS_RUST_WEBDAV to the compiled Rust examples")
	}
	dir := t.TempDir()
	upstream := startRustWebDAV(t, dav, dir)
	var failure atomic.Int32
	var refused, published atomic.Int32
	proxy := &httputil.ReverseProxy{
		Rewrite: func(req *httputil.ProxyRequest) { req.SetURL(upstream) },
		ModifyResponse: func(response *http.Response) error {
			if response.Request.Method == "MOVE" &&
				strings.HasSuffix(response.Request.Header.Get("Destination"), ".jsonl") && response.StatusCode/100 == 2 {
				published.Add(1)
				if failure.CompareAndSwap(2, 0) {
					return errors.New("publication response interrupted")
				}
			}
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) {
			http.Error(w, "publication response interrupted", http.StatusBadGateway)
		},
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPut && strings.HasSuffix(r.URL.Path, ".part") && failure.CompareAndSwap(1, 0) {
			refused.Add(1)
			http.Error(w, "temporarily unavailable", http.StatusServiceUnavailable)
			return
		}
		proxy.ServeHTTP(w, r)
	}))
	defer server.Close()
	address := server.URL + "/vault/"

	sender, receiver := t.TempDir(), t.TempDir()
	id := strings.TrimSpace(importRust(t, cli, sender, "add", "Go and Rust share a vault"))
	rust := rustWebDAVCLI(t, cli)
	rust(sender, "webdav", address, "user")
	rust(sender, "sync")
	rust(receiver, "webdav", address, "user")
	rust(receiver, "sync")
	rust(receiver, "note", id, "Правка из Rust")
	rust(receiver, "sync")

	db := importOpen(t, sender)
	device := syncMergeText(t, db, `SELECT value FROM meta WHERE key='device'`)
	importSQL(t, db, `UPDATE meta SET value='1048576' WHERE key='snap_bytes'`)
	now := time.Now()
	const title = "Правка из Go"
	if err := renameTask(t.Context(), db, id, title, now); err != nil {
		t.Fatal(err)
	}
	run := func(url string) (registerSyncReport, error) {
		return exchangePlainWebDAVRegisters(t.Context(), db, url, "user", "secret", now)
	}
	if _, err := run(server.URL + "/elsewhere/"); err == nil {
		t.Fatal("accepted a different WebDAV collection")
	}
	failure.Store(1)
	report, err := run(address)
	if report != (registerSyncReport{Pulled: 1}) || err == nil || !strings.Contains(err.Error(), "HTTP 503") || refused.Load() != 1 {
		t.Fatalf("failed PUT must preserve the pull and leave the outbox pending: %+v, %v", report, err)
	}
	if got := syncMergeText(t, db, `SELECT notes FROM tasks WHERE id=?`, id); got != "Правка из Rust" {
		t.Fatalf("Go did not project the incoming Rust edit: %q", got)
	}
	name := folderBatchName(device, 2)
	target := filepath.Join(dir, "vault", "lists", "log", name)
	var queued []byte
	if err := db.QueryRowContext(t.Context(), `SELECT body FROM outbox WHERE seq=2`).Scan(&queued); err != nil {
		t.Fatalf("the failed write did not retain the frozen log: %v", err)
	}
	if _, err := os.Stat(target); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("failed PUT left a visible log: %v", err)
	}
	failure.Store(2)
	report, err = run(address)
	if report != (registerSyncReport{}) || err == nil || !strings.Contains(err.Error(), "HTTP 502") {
		t.Fatalf("an unconfirmed MOVE must leave the outbox pending: %+v, %v", report, err)
	}
	if got := folderTestRead(t, target); !bytes.Equal(got, queued) {
		t.Fatal("WebDAV did not publish the exact bytes frozen before the PUT")
	}
	if got := syncMergeText(t, db, `SELECT count(*) FROM outbox`); got != "1" {
		t.Fatalf("an unconfirmed MOVE acknowledged the outbox: %s entries", got)
	}
	if report, err := run(address); report != (registerSyncReport{Pushed: 1}) || err != nil || published.Load() != 1 {
		t.Fatalf("retry must acknowledge the existing file without another MOVE: %+v, %v; moves=%d", report, err, published.Load())
	}
	if got := syncMergeText(t, db, `SELECT count(*) FROM outbox`); got != "0" {
		t.Fatalf("the successful retry left an outbox entry: %s", got)
	}
	if got := syncMergeText(t, db, `SELECT value FROM meta WHERE key='own_seq'`); got != "2" {
		t.Fatalf("the retry allocated another sequence: %s", got)
	}
	rust(receiver, "sync")
	if got := rust(receiver, "list"); got != "inbox\t\t"+title+"\n" {
		t.Fatalf("Rust did not apply Go's edit: %q", got)
	}

	importSQL(t, db, `UPDATE meta SET value='1' WHERE key='snap_bytes'`)
	if report, err := run(address); report != (registerSyncReport{}) || err != nil {
		t.Fatalf("WebDAV compaction: %+v, %v", report, err)
	}
	if _, err := os.Stat(target); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("compaction did not prune the acknowledged log: %v", err)
	}
	fresh := t.TempDir()
	rust(fresh, "webdav", address, "user")
	rust(fresh, "sync")
	if got := rust(fresh, "list"); got != "inbox\t\t"+title+"\n" {
		t.Fatalf("new Rust device did not recover from the Go snapshot: %q", got)
	}
}

func rustWebDAVCLI(t *testing.T, cli string) func(string, ...string) string {
	t.Helper()
	return func(data string, args ...string) string {
		t.Helper()
		cmd := exec.CommandContext(t.Context(), cli, append([]string{data}, args...)...)
		cmd.Env = append(os.Environ(), "LISTS_PASSWORD=secret")
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("Rust %v: %v: %s", args, err, out)
		}
		return string(out)
	}
}

func startRustWebDAV(t *testing.T, binary, dir string) *url.URL {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	cmd := exec.CommandContext(ctx, binary, dir, "0")
	cmd.Stderr = os.Stderr
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		cancel()
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cancel()
		_ = cmd.Wait()
	})
	type startup struct {
		line string
		err  error
	}
	started := make(chan startup, 1)
	go func() {
		line, err := bufio.NewReader(stdout).ReadString('\n')
		started <- startup{line, err}
	}()
	select {
	case ready := <-started:
		if ready.err != nil {
			t.Fatalf("Rust WebDAV did not start: %v", ready.err)
		}
		var port int
		if _, err := fmt.Sscanf(ready.line, "WebDAV on port %d,", &port); err != nil || port <= 0 || port > 65535 {
			t.Fatalf("Rust WebDAV did not announce its listening port: %q", ready.line)
		}
		return &url.URL{Scheme: "http", Host: fmt.Sprintf("127.0.0.1:%d", port)}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for Rust WebDAV")
		return nil
	}
}
