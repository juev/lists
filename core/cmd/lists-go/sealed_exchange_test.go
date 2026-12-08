package main

import (
	"bytes"
	"crypto/sha256"
	"fmt"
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

const fixturePhrase = "only-a-fixture-phrase"

func sealedFixture(t *testing.T, transport string) (legacy, remote, address, id string, rust func(...string) string) {
	t.Helper()
	reader := os.Getenv("LISTS_RUST_READER")
	if reader == "" {
		t.Skip("set LISTS_RUST_READER to the compiled Rust example")
	}
	ctx := t.Context()
	legacy, remote = t.TempDir(), t.TempDir()
	rust = func(args ...string) string {
		t.Helper()
		cmd := exec.CommandContext(ctx, reader, append([]string{legacy}, args...)...)
		cmd.Env = append(cmd.Environ(), "LISTS_SYNC_PASSPHRASE="+fixturePhrase)
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("Rust %s: %v\n%s", args[0], err, out)
		}
		return strings.TrimSpace(string(out))
	}
	id = rust("add", "Rust sealed task")
	address = remote
	if transport == "webdav" {
		server := httptest.NewServer(&webdav.Handler{Prefix: "/dav/", FileSystem: webdav.Dir(remote), LockSystem: webdav.NewMemLS()})
		t.Cleanup(server.Close)
		address = server.URL + "/dav/"
		rust("webdav", address, "")
	} else {
		rust("folder", address)
	}
	rust("sync")
	rust("encrypt-storage")
	t.Setenv("LISTS_SYNC_PASSPHRASE", fixturePhrase)
	return
}

func testSealedExchange(t *testing.T, transport string) {
	t.Helper()
	_, remote, address, id, rust := sealedFixture(t, transport)
	ctx := t.Context()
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

func TestCLISealedAttachmentsWithRust(t *testing.T) {
	for _, transport := range []string{"folder", "webdav"} {
		t.Run(transport, func(t *testing.T) {
			legacy, remote, address, id, rust := sealedFixture(t, transport)
			fixture := func(name, text string) (string, string) {
				file := filepath.Join(t.TempDir(), name)
				if err := os.WriteFile(file, []byte(text), 0600); err != nil {
					t.Fatal(err)
				}
				return file, fmt.Sprintf("%x", sha256.Sum256([]byte(text)))
			}
			fromRust := strings.Repeat("Rust attachment\n", 5000) + "end"
			file, digest := fixture("rust.txt", fromRust)
			attachment := rust("attach", id, file)
			if got := rust("sync"); !strings.Contains(got, "uploaded: 1") {
				t.Fatal(got)
			}
			pattern := filepath.Join(remote, "lists", "blobs", "*", "*")
			files, err := filepath.Glob(pattern)
			if err != nil || len(files) != 1 || filepath.Base(files[0]) == digest {
				t.Fatalf("expected one hidden Rust blob: %v (%v)", files, err)
			}
			body, err := os.ReadFile(files[0])
			if err != nil || len(body) <= len(fromRust) || !bytes.HasPrefix(body, []byte("LSE1")) {
				t.Fatalf("missing encrypted multi-chunk Rust fixture: %v", err)
			}
			dir, goCLI := listFixture(t)
			prefix := "sealed-" + transport
			goCLI(prefix+"-exchange", address)
			if got := goCLI("files-json", id); !strings.Contains(got, attachment) || !strings.Contains(got, `"present":false`) {
				t.Fatalf("expected metadata without local content: %s", got)
			}
			if err := os.WriteFile(files[0], body[:len(body)-1], 0600); err != nil {
				t.Fatal(err)
			}
			cmd := prefix + "-attachments"
			if err := run(t.Context(), io.Discard, []string{dir, cmd, address}); err == nil || !strings.Contains(err.Error(), "authentication") {
				t.Fatalf("expected authenticated rejection of truncated attachment: %v", err)
			}
			if entries, err := os.ReadDir(filepath.Join(dir, "blobs")); err != nil || len(entries) != 0 {
				t.Fatalf("failed download left a blob or part file: %v (%v)", entries, err)
			}
			if err := os.WriteFile(files[0], body, 0600); err != nil {
				t.Fatal(err)
			}
			db, err := openDatabase(dir, "rw")
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			if _, err := db.Exec(`INSERT INTO meta(key,value) VALUES ('max_file_bytes','65536')`); err != nil {
				t.Fatal(err)
			}
			if err := run(t.Context(), io.Discard, []string{dir, cmd, address}); err == nil || !strings.Contains(err.Error(), "file limit") {
				t.Fatalf("expected limit refusal for decrypted content: %v", err)
			}
			if _, err := db.Exec(`DELETE FROM meta WHERE key='max_file_bytes'`); err != nil {
				t.Fatal(err)
			}
			if got := goCLI(cmd, address); got != "uploaded: 0, downloaded: 1, waiting: 0" {
				t.Fatal(got)
			}
			if got, err := os.ReadFile(filepath.Join(dir, "blobs", digest)); err != nil || string(got) != fromRust {
				t.Fatalf("incorrect Rust → Go attachment: %d bytes (%v)", len(got), err)
			}
			fromGo := strings.Repeat("go-content-01234", 8192)
			file, digest = fixture("go.txt", fromGo)
			goCLI("attach", id, file)
			goCLI(prefix+"-exchange", address)
			if got := goCLI(cmd, address); got != "uploaded: 1, downloaded: 0, waiting: 0" {
				t.Fatal(got)
			}
			paths, err := filepath.Glob(pattern)
			if err != nil || len(paths) != 2 {
				t.Fatalf("want two remote blobs and no staged objects: %v (%v)", paths, err)
			}
			for _, path := range paths {
				if path == files[0] {
					continue
				}
				wire, err := os.ReadFile(path)
				if name := filepath.Base(path); err != nil || len(name) != 64 || name == digest || !bytes.HasPrefix(wire, []byte("LSE1")) || bytes.Contains(wire, []byte("go-content-01234")) {
					t.Fatalf("Go uploaded an unsealed name or body: %v", err)
				}
				if _, err := db.Exec(`DELETE FROM blobs_uploaded WHERE sha256=?`, digest); err != nil {
					t.Fatal(err)
				}
				if got := goCLI(cmd, address); got != "uploaded: 0, downloaded: 0, waiting: 0" {
					t.Fatal(got)
				}
				if got, err := os.ReadFile(path); err != nil || !bytes.Equal(got, wire) {
					t.Fatalf("retry rewrote the existing attachment: %v", err)
				}
			}
			if got := rust("sync"); !strings.Contains(got, "downloaded: 1") {
				t.Fatal(got)
			}
			if got, err := os.ReadFile(filepath.Join(legacy, "blobs", digest)); err != nil || string(got) != fromGo {
				t.Fatalf("incorrect Go → Rust attachment: %d bytes (%v)", len(got), err)
			}
		})
	}
}

func TestCLISealedCompactionRecoversInFreshRust(t *testing.T) {
	for _, transport := range []string{"folder", "webdav"} {
		t.Run(transport, func(t *testing.T) {
			_, remote, address, id, _ := sealedFixture(t, transport)
			dir, goCLI := listFixture(t)
			prefix := "sealed-" + transport
			goCLI(prefix+"-exchange", address)
			goCLI("rename", id, "Before sealed compaction")
			goCLI(prefix+"-exchange", address)
			goCLI("rename", id, "Recovered after sealed compaction")
			goCLI(prefix+"-exchange", address)
			logDir := filepath.Join(remote, "lists", "log")
			logs, err := filepath.Glob(filepath.Join(logDir, "*.jsonl"))
			if err != nil || len(logs) != 2 {
				t.Fatalf("expected two uncompacted Go logs: %v (%v)", logs, err)
			}
			stem := strings.TrimSuffix(filepath.Base(logs[1]), ".jsonl")
			mark := filepath.Join(logDir, stem+".snap")
			if err := os.Mkdir(mark, 0700); err != nil {
				t.Fatal(err)
			}
			args := []string{dir, prefix + "-compact", address}
			if err := run(t.Context(), io.Discard, args); err == nil {
				t.Fatal("compaction ignored the failed marker publication")
			}
			snap := filepath.Join(remote, "lists", "snap", stem+".jsonl")
			body, err := os.ReadFile(snap)
			if err != nil || !bytes.HasPrefix(body, []byte("LSE1")) {
				t.Fatalf("expected an authenticated snapshot before marker publication: %v", err)
			}
			for _, log := range logs {
				if _, err := os.Stat(log); err != nil {
					t.Fatalf("failed marker write removed a covered log: %v", err)
				}
			}
			if err := os.Remove(mark); err != nil {
				t.Fatal(err)
			}
			goCLI(args[1:]...)
			if got, err := os.ReadFile(snap); err != nil || !bytes.Equal(got, body) {
				t.Fatalf("compaction retry rewrote the snapshot: %v", err)
			}
			if info, err := os.Stat(mark); err != nil || !info.Mode().IsRegular() || info.Size() != 0 {
				t.Fatalf("expected a clear, empty marker: %v", err)
			}
			for _, log := range logs {
				if _, err := os.Stat(log); !os.IsNotExist(err) {
					t.Fatalf("verified snapshot did not replace covered log: %v", err)
				}
			}
			fresh := t.TempDir()
			connect := []string{transport, address}
			if transport == "webdav" {
				connect = append(connect, "")
			}
			for _, args := range [][]string{connect, {"sync"}, {"list"}} {
				cmd := exec.CommandContext(t.Context(), os.Getenv("LISTS_RUST_READER"), append([]string{fresh}, args...)...)
				out, err := cmd.CombinedOutput()
				if err != nil || args[0] == "list" && string(out) != "inbox		Recovered after sealed compaction\n" {
					t.Fatalf("fresh Rust %s: %s (%v)", args[0], out, err)
				}
			}
		})
	}
}
