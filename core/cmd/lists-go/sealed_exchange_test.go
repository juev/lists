package main

import (
	"bytes"
	"io"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/net/webdav"
)

func TestCLISealedExchangeWithRust(t *testing.T) {
	for _, transport := range []string{"folder", "webdav"} {
		t.Run(transport, func(t *testing.T) { testSealedExchange(t, transport) })
	}
}

func testSealedExchange(t *testing.T, transport string) {
	t.Helper()
	reader := os.Getenv("LISTS_RUST_READER")
	if reader == "" {
		t.Skip("set LISTS_RUST_READER to the compiled Rust example")
	}
	ctx := t.Context()
	legacy, remote := t.TempDir(), t.TempDir()
	const fixturePhrase = "only-a-fixture-phrase"
	rust := func(args ...string) string {
		t.Helper()
		cmd := exec.CommandContext(ctx, reader, append([]string{legacy}, args...)...)
		cmd.Env = append(cmd.Environ(), "LISTS_SYNC_PASSPHRASE="+fixturePhrase)
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("Rust %s: %v\n%s", args[0], err, out)
		}
		return strings.TrimSpace(string(out))
	}
	id := rust("add", "Rust sealed task")
	address := remote
	if transport == "webdav" {
		server := httptest.NewServer(&webdav.Handler{Prefix: "/dav/", FileSystem: webdav.Dir(remote), LockSystem: webdav.NewMemLS()})
		defer server.Close()
		address = server.URL + "/dav/"
		rust("webdav", address, "")
	} else {
		rust("folder", address)
	}
	rust("sync")
	rust("encrypt-storage")
	t.Setenv("LISTS_SYNC_PASSPHRASE", fixturePhrase)
	dir, goCLI := listFixture(t)
	command := "sealed-" + transport + "-exchange"
	goCLI(command, address)
	if got := goCLI("list"); got != "inbox\t\tRust sealed task" {
		t.Fatalf("Go lost the encrypted Rust task: %q", got)
	}
	if err := run(ctx, io.Discard, []string{dir, transport + "-exchange", address}); err == nil {
		t.Fatal("unencrypted command accepted the sealed vault")
	}
	wrong, _ := listFixture(t)
	t.Setenv("LISTS_SYNC_PASSPHRASE", "wrong-fixture-phrase")
	if err := run(ctx, io.Discard, []string{wrong, command, address}); err == nil || !strings.Contains(err.Error(), "passphrase") || strings.Contains(err.Error(), "wrong-fixture-phrase") {
		t.Fatalf("expected a redacted passphrase refusal: %v", err)
	}
	t.Setenv("LISTS_SYNC_PASSPHRASE", fixturePhrase)
	text := strings.Repeat("chunk-boundary-", 5000)
	goCLI("note", id, text)
	db, err := openDatabase(dir, "rw")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var device string
	if err := db.QueryRow(`SELECT value FROM meta WHERE key='device'`).Scan(&device); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`CREATE TRIGGER hold_frozen_log BEFORE DELETE ON outbox BEGIN SELECT RAISE(ABORT,'blocked outbox delete'); END`); err != nil {
		t.Fatal(err)
	}
	if err := run(ctx, io.Discard, []string{dir, command, address}); err == nil || !strings.Contains(err.Error(), "blocked outbox delete") {
		t.Fatalf("expected a replay after successful publication: %v", err)
	}
	file := filepath.Join(remote, "lists", "log", device+"-0000000001.jsonl")
	first, err := os.ReadFile(file)
	if err != nil || len(first) <= 65536 || !bytes.HasPrefix(first, []byte("LSE1")) || bytes.Contains(first, []byte("chunk-boundary-")) {
		t.Fatalf("missing multi-chunk encrypted Go log: length %d (%v)", len(first), err)
	}
	if _, err := db.Exec(`DROP TRIGGER hold_frozen_log`); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, first[:len(first)-1], 0600); err != nil {
		t.Fatal(err)
	}
	if err := run(ctx, io.Discard, []string{dir, command, address}); err == nil || !strings.Contains(err.Error(), "authentication") {
		t.Fatalf("truncated ciphertext was accepted: %v", err)
	}
	var pending int
	if err := db.QueryRow(`SELECT count(*) FROM outbox`).Scan(&pending); err != nil || pending != 1 {
		t.Fatalf("invalid ciphertext consumed the saved outbox: %d (%v)", pending, err)
	}
	if err := os.WriteFile(file, first, 0600); err != nil {
		t.Fatal(err)
	}
	goCLI(command, address)
	if got, err := os.ReadFile(file); err != nil || !bytes.Equal(got, first) {
		t.Fatalf("retry rewrote the ciphertext: %v", err)
	}
	rust("sync")
	if got := rust("note", id); got != `"`+text+`"` {
		t.Fatalf("Rust did not decrypt the Go note: got %d bytes", len(got))
	}
}
