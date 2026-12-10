package main

import (
	"bytes"
	"errors"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/juev/lists/web/internal/syncwire"
)

func TestExchangePlainFolderContinuesRustOutbox(t *testing.T) {
	cli := os.Getenv("LISTS_RUST_READER")
	if cli == "" {
		t.Skip("set LISTS_RUST_READER to the compiled lists example")
	}
	sender, receiver, vaultDir := t.TempDir(), t.TempDir(), t.TempDir()
	id := strings.TrimSpace(importRust(t, cli, sender, "add", "Folder handoff"))
	importRust(t, cli, sender, "folder", vaultDir)
	importRust(t, cli, sender, "sync")
	importRust(t, cli, receiver, "folder", vaultDir)
	importRust(t, cli, receiver, "sync")
	importRust(t, cli, sender, "note", id, "Resumed in Go")

	db := importOpen(t, sender)
	device := syncMergeText(t, db, `SELECT value FROM meta WHERE key='device'`)
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	logPath := "lists/log/" + folderBatchName(device, 2)
	target := filepath.Join(vaultDir, logPath)
	if err := os.Mkdir(target, 0700); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.CommandContext(t.Context(), cli, sender, "sync").CombinedOutput(); err == nil {
		t.Fatalf("Rust published over a directory: %s", out)
	}
	if err := os.Remove(target); err != nil {
		t.Fatal(err)
	}
	remoteID := strings.TrimSpace(importRust(t, cli, receiver, "add", "Incoming from Rust"))
	importRust(t, cli, receiver, "sync")
	var remoteFile string
	for _, dir := range []string{"log", "snap"} {
		names, err := filepath.Glob(filepath.Join(vaultDir, "lists", dir, "*-0000000001.jsonl"))
		if err != nil {
			t.Fatal(err)
		}
		for _, name := range names {
			if filepath.Base(name) != folderBatchName(device, 1) {
				remoteFile = name
			}
		}
	}
	if remoteFile == "" {
		t.Fatal("expected an incoming log or compacted snapshot")
	}
	remoteBody := folderTestRead(t, remoteFile)

	db = importOpen(t, sender)
	var pending []byte
	if err := db.QueryRowContext(t.Context(), `SELECT body FROM outbox WHERE seq=2`).Scan(&pending); err != nil {
		t.Fatalf("expected Rust's interrupted log in the outbox: %v", err)
	}

	metaPath := filepath.Join(vaultDir, "lists", "vault.json")
	originalVault := folderTestRead(t, metaPath)
	folder := openFolderTestRoot(t, vaultDir)
	wrongFolder := openFolderTestRoot(t, t.TempDir())
	if err := wrongFolder.Mkdir("lists", 0700); err != nil {
		t.Fatal(err)
	}
	if err := wrongFolder.WriteFile("lists/vault.json", originalVault, 0600); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	if _, err := exchangePlainFolderRegisters(t.Context(), db, wrongFolder, now); err == nil {
		t.Fatal("accepted a different folder claiming the same vault ID")
	}

	// Refuse a replacement at the configured path before the first binding.
	checkpoint := "lists/snap/" + folderBatchName(device, 1)
	if err := folder.Rename(checkpoint, checkpoint+".hidden"); err != nil {
		t.Fatal(err)
	}
	if _, err := exchangePlainFolderRegisters(t.Context(), db, folder, now); err == nil || !strings.Contains(err.Error(), "missing the last acknowledged") {
		t.Fatalf("bound to a vault missing the Rust checkpoint: %v", err)
	}
	if err := folder.Rename(checkpoint+".hidden", checkpoint); err != nil {
		t.Fatal(err)
	}
	if got := syncMergeText(t, db, `SELECT value FROM meta WHERE key='own_seq'`); got != "2" {
		t.Fatalf("refused binding changed the Rust sequence to %s", got)
	}
	if got := syncMergeText(t, db, `SELECT count(*) FROM meta WHERE key='go_folder_vault'`); got != "0" {
		t.Fatal("refused binding recorded a vault ID")
	}

	if err := os.WriteFile(remoteFile, remoteBody[:len(remoteBody)-1], 0600); err != nil {
		t.Fatal(err)
	}
	if report, err := exchangePlainFolderRegisters(t.Context(), db, folder, now); err == nil || report != (registerSyncReport{}) {
		t.Fatalf("accepted unfinished incoming log: %+v, %v", report, err)
	}
	if got := syncMergeText(t, db, `SELECT count(*) FROM meta WHERE key='blobs_whole'`); got != "0" {
		t.Fatal("unfinished exchange was marked whole")
	}
	if _, err := folder.Stat(logPath); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("published before the incoming pass completed: %v", err)
	}
	if err := os.WriteFile(remoteFile, remoteBody, 0600); err != nil {
		t.Fatal(err)
	}
	importSQL(t, db, `CREATE TRIGGER reject_folder_ack BEFORE INSERT ON meta
		WHEN NEW.key='log_bytes' BEGIN SELECT RAISE(ABORT, 'ack refused'); END`)
	if report, err := exchangePlainFolderRegisters(t.Context(), db, folder, now); report.Pulled == 0 || err == nil || !strings.Contains(err.Error(), "ack refused") {
		t.Fatalf("expected an inbound Rust task and a failed acknowledgement: %+v, %v", report, err)
	}
	if got := syncMergeText(t, db, `SELECT title FROM tasks WHERE id=?`, remoteID); got != "Incoming from Rust" {
		t.Fatalf("Go did not project the incoming task: %q", got)
	}
	var stillPending []byte
	if err := db.QueryRowContext(t.Context(), `SELECT body FROM outbox WHERE seq=2`).Scan(&stillPending); err != nil {
		t.Fatal(err)
	}
	if got := folderTestRead(t, target); !bytes.Equal(got, pending) || !bytes.Equal(stillPending, pending) {
		t.Fatal("the published or queued log differs from the original Rust outbox")
	}
	before, err := folder.Stat(logPath)
	if err != nil {
		t.Fatal(err)
	}
	importSQL(t, db, `DROP TRIGGER reject_folder_ack`)
	for _, changedVault := range []string{
		`{"format":4,"vault":"encrypted"}`,
		`{"format":2,"vault":"different"}`,
	} {
		if err := os.WriteFile(metaPath, []byte(changedVault), 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := exchangePlainFolderRegisters(t.Context(), db, folder, now); err == nil {
			t.Fatalf("accepted a replaced vault: %s", changedVault)
		}
	}
	if err := os.WriteFile(metaPath, originalVault, 0600); err != nil {
		t.Fatal(err)
	}
	if report, err := exchangePlainFolderRegisters(t.Context(), db, folder, now); err != nil || report != (registerSyncReport{Pushed: 1}) {
		t.Fatalf("retry in the same folder: %+v, %v", report, err)
	}
	after, err := folder.Stat(logPath)
	if err != nil || !os.SameFile(before, after) {
		t.Fatalf("retry replaced the published log: %v", err)
	}
	importRust(t, cli, receiver, "sync")
	if got := importRust(t, cli, receiver, "note", id); got != "\"Resumed in Go\"\n" {
		t.Fatalf("Rust receiver saw %q", got)
	}

	// Force the bytes threshold without depending on the compression ratio of
	// the fixture. The log must survive until the snapshot marker is published.
	importSQL(t, db, `UPDATE meta SET value='1' WHERE key='snap_bytes'`)
	name := folderBatchName(device, 2)
	marker := "lists/log/" + strings.TrimSuffix(name, ".jsonl") + ".snap"
	if err := folder.Mkdir(marker, 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := exchangePlainFolderRegisters(t.Context(), db, folder, now); err == nil {
		t.Fatal("compaction unexpectedly published the marker over a directory")
	}
	if got := folderTestRead(t, target); !bytes.Equal(got, pending) {
		t.Fatal("compaction changed the log before publishing the marker")
	}
	if err := folder.Remove(marker); err != nil {
		t.Fatal(err)
	}
	if report, err := exchangePlainFolderRegisters(t.Context(), db, folder, now); err != nil || report != (registerSyncReport{}) {
		t.Fatalf("compaction retry: %+v, %v", report, err)
	}
	if _, err := folder.Stat(logPath); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("covered log remained after compaction: %v", err)
	}
	if info, err := folder.Stat(marker); err != nil || info.Size() != 0 {
		t.Fatalf("compaction did not leave an empty marker: %v", err)
	}
	snapshot := folderTestRead(t, filepath.Join(vaultDir, "lists", "snap", name))
	if !bytes.HasPrefix(snapshot, []byte{0x1f, 0x8b}) {
		t.Fatal("compaction did not write a gzip snapshot")
	}
	batch, err := syncwire.Decode(snapshot)
	if err != nil || batch.Header.Covers[device] != 2 || len(batch.Header.Covers) < 2 {
		t.Fatalf("wrong snapshot coverage: %+v, %v", batch.Header, err)
	}
	fresh := t.TempDir()
	importRust(t, cli, fresh, "folder", vaultDir)
	importRust(t, cli, fresh, "sync")
	if got := importRust(t, cli, fresh, "note", id); got != "\"Resumed in Go\"\n" {
		t.Fatalf("fresh Rust device missed the Go snapshot: %q", got)
	}
}

func TestFolderLogPublicationRefusesDifferentBytes(t *testing.T) {
	dir := t.TempDir()
	folder := openFolderTestRoot(t, dir)
	if err := folder.MkdirAll("lists/log", 0700); err != nil {
		t.Fatal(err)
	}
	if err := folder.WriteFile("lists/vault.json", []byte(`{"format":2,"vault":"original"}`), 0600); err != nil {
		t.Fatal(err)
	}
	const device = "aaaaaaaaaaaa"
	target := "lists/log/" + folderBatchName(device, 1)
	if err := folder.WriteFile(target, []byte("first"), 0600); err != nil {
		t.Fatal(err)
	}
	checkVault := func() error { return verifyPlainFolderVault(folder, "original") }
	if err := (folderSyncFiles{folder}).Put(target, []byte("other"), false, checkVault); !errors.Is(err, fs.ErrExist) {
		t.Fatalf("expected a refusal to replace an immutable log: %v", err)
	}
	if got := string(folderTestRead(t, filepath.Join(dir, target))); got != "first" {
		t.Fatalf("publication changed the existing log to %q", got)
	}
}

func openFolderTestRoot(t *testing.T, dir string) *os.Root {
	t.Helper()
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = root.Close() })
	return root
}

func folderTestRead(t *testing.T, path string) []byte {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return data
}
