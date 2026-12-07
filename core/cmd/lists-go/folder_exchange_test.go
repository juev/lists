package main

import (
	"bytes"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestCLIInitializesFolderForRustWithoutReplacingVault(t *testing.T) {
	reader := os.Getenv("LISTS_RUST_READER")
	if reader == "" {
		t.Skip("set LISTS_RUST_READER to the compiled Rust example")
	}
	ctx := t.Context()
	legacy, candidate, remote := t.TempDir(), filepath.Join(t.TempDir(), "fresh"), t.TempDir()
	goCLI := func(args ...string) {
		t.Helper()
		if err := run(ctx, io.Discard, args); err != nil {
			t.Fatal(err)
		}
	}
	goCLI("folder-init", remote)
	read := func(rel string) []byte {
		t.Helper()
		body, err := os.ReadFile(filepath.Join(remote, rel))
		if err != nil {
			t.Fatal(err)
		}
		return body
	}
	current := read("lists/vault.json")
	moved := read("lists/v1/vault.json")
	var v, m struct {
		Format int    `json:"format"`
		Vault  string `json:"vault"`
	}
	if json.Unmarshal(current, &v) != nil || json.Unmarshal(moved, &m) != nil || v.Format != 2 || m.Format != 3 || v.Vault == "" || m.Vault != v.Vault {
		t.Fatalf("unexpected vault metadata: %+v / %+v", v, m)
	}
	goCLI(candidate, "init")
	goCLI(candidate, "add", "inbox", "Started in Go")
	goCLI(candidate, "folder-exchange", remote)
	rust := func(args ...string) string {
		t.Helper()
		out, err := exec.Command(reader, append([]string{legacy}, args...)...).CombinedOutput()
		if err != nil {
			t.Fatalf("Rust %s: %v\n%s", args[0], err, out)
		}
		return string(out)
	}
	rust("folder", remote)
	rust("sync")
	if got := rust("list"); got != "inbox		Started in Go\n" {
		t.Fatalf("Rust could not join Go storage: %s", got)
	}
	if err := run(ctx, io.Discard, []string{"folder-init", remote}); err == nil {
		t.Fatal("folder-init accepted an existing vault")
	}
	if !bytes.Equal(current, read("lists/vault.json")) || !bytes.Equal(moved, read("lists/v1/vault.json")) {
		t.Fatal("the existing vault was changed")
	}
}

func TestCLIFolderExchangesRegistersWithRustAndRetriesFrozenLog(t *testing.T) {
	reader := os.Getenv("LISTS_RUST_READER")
	if reader == "" {
		t.Skip("set LISTS_RUST_READER to the compiled Rust example")
	}
	ctx := t.Context()
	legacy, candidate, remote := t.TempDir(), filepath.Join(t.TempDir(), "fresh"), t.TempDir()
	rust := func(args ...string) string {
		t.Helper()
		out, err := exec.Command(reader, append([]string{legacy}, args...)...).CombinedOutput()
		if err != nil {
			t.Fatalf("Rust %s: %v\n%s", args[0], err, out)
		}
		return string(out)
	}
	id := strings.TrimSpace(rust("add", "Started in Rust"))
	rust("folder", remote)
	rust("sync")
	if err := run(ctx, io.Discard, []string{candidate, "init"}); err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	exchange := func() error {
		out.Reset()
		return run(ctx, &out, []string{candidate, "folder-exchange", remote})
	}
	db, err := openDatabase(candidate, "rw")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	vaultPath := filepath.Join(remote, "lists", "vault.json")
	vault, err := os.ReadFile(vaultPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(vaultPath, []byte(`{"format":4,"vault":"11111111-1111-1111-1111-111111111111"}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := exchange(); err == nil || !strings.Contains(err.Error(), "unsealed v2 vault") {
		t.Fatalf("Go did not refuse an encrypted vault: %v", err)
	}
	if err := os.WriteFile(vaultPath, vault, 0600); err != nil {
		t.Fatal(err)
	}
	if err := exchange(); err != nil || !strings.Contains(out.String(), "pushed: 0") {
		t.Fatalf("initial Go pull: %v %s", err, &out)
	}
	var title, device string
	if err := db.QueryRow(`SELECT title FROM tasks WHERE id=?`, id).Scan(&title); err != nil || title != "Started in Rust" {
		t.Fatalf("Rust task not materialized by Go: %q %v", title, err)
	}
	if err := db.QueryRow(`SELECT value FROM meta WHERE key='device'`).Scan(&device); err != nil {
		t.Fatal(err)
	}
	if err := run(ctx, io.Discard, []string{candidate, "rename", id, "Changed in Go"}); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`CREATE TRIGGER refuse_outbox_ack BEFORE DELETE ON outbox BEGIN SELECT RAISE(ABORT,'ack refused'); END`); err != nil {
		t.Fatal(err)
	}
	if err := exchange(); err == nil || !strings.Contains(err.Error(), "ack refused") {
		t.Fatalf("simulated ack loss did not fail: %v", err)
	}
	path := filepath.Join(remote, "lists", "log", device+"-0000000001.jsonl")
	original, err := os.ReadFile(path)
	if err != nil || !bytes.Contains(original, []byte("Changed in Go")) {
		t.Fatalf("first publication missing: %v", err)
	}
	var queued []byte
	if err := db.QueryRow(`SELECT body FROM outbox WHERE seq=1`).Scan(&queued); err != nil || !bytes.Equal(queued, original) {
		t.Fatalf("frozen outbox does not match the file: %v", err)
	}
	if _, err := db.Exec(`DROP TRIGGER refuse_outbox_ack`); err != nil {
		t.Fatal(err)
	}
	if err := exchange(); err != nil || !strings.Contains(out.String(), "pushed: 1") {
		t.Fatalf("retry did not acknowledge one log: %v %s", err, &out)
	}
	if data, err := os.ReadFile(path); err != nil || !bytes.Equal(data, original) {
		t.Fatalf("retry changed the immutable file: %v", err)
	}
	if report := rust("sync"); !strings.Contains(report, "pulled: 1, pushed: 0") {
		t.Fatalf("Rust did not consume exactly one Go register: %s", report)
	}
	if got := rust("list"); got != "inbox\t\tChanged in Go\n" {
		t.Fatalf("Rust view disagrees: %s", got)
	}
	if err := exchange(); err != nil || out.String() != "pulled: 0, pushed: 0\n" {
		t.Fatalf("quiescent Go sync did work: %v %s", err, &out)
	}
	backup := filepath.Join(t.TempDir(), "bound.listsbackup")
	if err := run(ctx, io.Discard, []string{candidate, "backup", backup}); err != nil {
		t.Fatal(err)
	}
	if err := run(ctx, io.Discard, []string{candidate, "restore-backup", backup}); err == nil || !strings.Contains(err.Error(), "requires sync to be off") {
		t.Fatalf("offline restore did not refuse a folder-bound store: %v", err)
	}
	var after string
	if err := db.QueryRow(`SELECT value FROM meta WHERE key='device'`).Scan(&after); err != nil || after != device {
		t.Fatalf("offline restore changed the device of a bound store: %v", err)
	}
}
