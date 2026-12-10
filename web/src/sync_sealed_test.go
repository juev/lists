package main

import (
	"bytes"
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestEncryptedSyncWithRust(t *testing.T) {
	cli := os.Getenv("LISTS_RUST_READER")
	if cli == "" {
		t.Skip("set LISTS_RUST_READER to the compiled Rust lists example")
	}
	const passphrase = "тестовая фраза 🔐"
	t.Setenv("LISTS_SYNC_PASSPHRASE", passphrase)
	for _, kind := range []string{"folder", "webdav"} {
		t.Run(kind, func(t *testing.T) {
			testEncryptedSyncWithRust(t, cli, kind, passphrase)
		})
	}
}

func testEncryptedSyncWithRust(t *testing.T, cli, kind, passphrase string) {
	t.Helper()
	backing := t.TempDir()
	goDir, rustDir := t.TempDir(), t.TempDir()
	rust := rustWebDAVCLI(t, cli)
	var config []string
	folder := openFolderTestRoot(t, backing)
	address := ""
	vaultDir := backing
	if kind == "folder" {
		config = []string{"folder", backing}
	} else {
		dav := os.Getenv("LISTS_RUST_WEBDAV")
		if dav == "" {
			t.Skip("set LISTS_RUST_WEBDAV to the compiled Rust WebDAV example")
		}
		address = startRustWebDAV(t, dav, backing).String() + "/sealed/"
		config = []string{"webdav", address, "user"}
		vaultDir = filepath.Join(backing, "sealed")
	}

	id := strings.TrimSpace(rust(goDir, "add", "Тест зашифрованного хранилища"))
	rust(goDir, config...)
	rust(goDir, "sync")
	rust(goDir, "encrypt-storage")
	rust(rustDir, config...)
	rust(rustDir, "sync")

	const rustNote = "Зашифрованная правка Rust"
	rust(rustDir, "note", id, rustNote)
	rustBody := bytes.Repeat([]byte("Содержимое из Rust\n"), 8000)
	goBody := bytes.Repeat([]byte("Содержимое из Go\n"), 9000)
	input := t.TempDir()
	attach := func(data, name string, body []byte) string {
		t.Helper()
		file := filepath.Join(input, name)
		if err := os.WriteFile(file, body, 0600); err != nil {
			t.Fatal(err)
		}
		rust(data, "attach", id, file)
		return fmt.Sprintf("%x", sha256.Sum256(body))
	}
	rustDigest := attach(rustDir, "rust.txt", rustBody)
	goDigest := attach(goDir, "go.txt", goBody)
	rust(rustDir, "sync")
	rustDB := importOpen(t, rustDir)
	peer := syncMergeText(t, rustDB, `SELECT value FROM meta WHERE key='device'`)
	seq := syncSealSequence(t, rustDB)
	if err := rustDB.Close(); err != nil {
		t.Fatal(err)
	}

	db := importOpen(t, goDir)
	device := syncMergeText(t, db, `SELECT value FROM meta WHERE key='device'`)
	lastSeq := syncSealSequence(t, db)
	open := func(phrase string) (*sealedSyncFiles, error) {
		if kind == "folder" {
			return openSealedFolder(t.Context(), db, folder, phrase)
		}
		return openSealedWebDAV(t.Context(), db, address, "user", "secret", phrase)
	}
	const wrong = "неверная парольная фраза"
	if _, err := open(wrong); err == nil || !strings.Contains(err.Error(), "passphrase") || strings.Contains(err.Error(), wrong) {
		t.Fatalf("expected a redacted passphrase refusal: %v", err)
	}
	if got := syncMergeText(t, db, `SELECT count(*) FROM meta WHERE key=?`, "go_"+kind+"_sealed_vault"); got != "0" ||
		syncSealSequence(t, db) != lastSeq {
		t.Fatal("wrong passphrase mutated sync state")
	}
	sealed, err := open(passphrase)
	if err != nil {
		t.Fatal(err)
	}
	checkpoint := filepath.Join(vaultDir, "lists", "log", folderBatchName(peer, seq))
	if _, err := os.Stat(checkpoint); errors.Is(err, fs.ErrNotExist) {
		checkpoint = filepath.Join(vaultDir, "lists", "snap", folderBatchName(peer, seq))
	}
	cryptogram := folderTestRead(t, checkpoint)
	now := time.Now()
	before := syncMergeText(t, db, `SELECT coalesce((SELECT seq FROM peers WHERE device=?),0)`, peer)
	if err := os.WriteFile(checkpoint, cryptogram[:len(cryptogram)-1], 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := sealed.exchangeRegisters(t.Context(), db, now); err == nil || !strings.Contains(err.Error(), "authentication") {
		t.Fatalf("register pass accepted a truncated sealed file: %v", err)
	}
	if got := syncMergeText(t, db, `SELECT coalesce((SELECT seq FROM peers WHERE device=?),0)`, peer); got != before {
		t.Fatalf("truncated sealed file advanced its cursor: %s to %s", before, got)
	}
	if err := os.WriteFile(checkpoint, cryptogram, 0600); err != nil {
		t.Fatal(err)
	}
	const forged = "aaaaaaaaaaaa"
	if forged == device || forged == peer {
		t.Fatal("fixture device unexpectedly matched the foreign path")
	}
	foreignLog := filepath.Join(vaultDir, "lists", "log", folderBatchName(forged, 1))
	if err := os.WriteFile(foreignLog, cryptogram, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := sealed.exchangeRegisters(t.Context(), db, now); err == nil || !strings.Contains(err.Error(), "authentication") {
		t.Fatalf("copied ciphertext authenticated under a different path: %v", err)
	}
	if got := syncMergeText(t, db, `SELECT count(*) FROM peers WHERE device=?`, forged); got != "0" {
		t.Fatal("moved ciphertext advanced a peer cursor")
	}
	if err := os.Remove(foreignLog); err != nil {
		t.Fatal(err)
	}

	importSQL(t, db, `UPDATE meta SET value='1048576' WHERE key='snap_bytes'`)
	const goTitle = "Зашифрованная правка Go"
	if err := renameTask(t.Context(), db, id, goTitle, now); err != nil {
		t.Fatal(err)
	}
	report, err := sealed.exchangeRegisters(t.Context(), db, now)
	if err != nil || report.Pushed == 0 {
		t.Fatalf("register pass: %+v, %v", report, err)
	}
	if got := syncMergeText(t, db, `SELECT notes FROM tasks WHERE id=?`, id); got != rustNote {
		t.Fatalf("Go did not apply the encrypted Rust register: %q", got)
	}
	logPath := filepath.Join(vaultDir, "lists", "log", folderBatchName(device, lastSeq+1))
	assertEncryptedSyncFile(t, folderTestRead(t, logPath), []byte(goTitle))
	rust(rustDir, "sync")
	if got := rust(rustDir, "list"); got != "inbox\t\t"+goTitle+"\n" {
		t.Fatalf("Rust did not apply the encrypted Go log: %q", got)
	}

	blobPath := func(digest string) string {
		return "lists/blobs/" + digest[:2] + "/" + digest
	}
	rustRemote := filepath.Join(vaultDir, sealed.physicalBlob(blobPath(rustDigest)))
	sealedRustBlob := folderTestRead(t, rustRemote)
	assertEncryptedSyncFile(t, sealedRustBlob, rustBody[:128])
	// Keep a complete non-final chunk but remove its successor.
	const firstChunk = 4 + 19 + (64 << 10) + 16
	if len(sealedRustBlob) <= firstChunk {
		t.Fatal("fixture did not span more than one encrypted chunk")
	}
	if err := os.WriteFile(rustRemote, sealedRustBlob[:firstChunk], 0600); err != nil {
		t.Fatal(err)
	}
	local := openFolderTestRoot(t, goDir)
	blobs, err := sealed.exchangeBlobs(t.Context(), db, local, 0)
	if err != nil || blobs.Waiting != 1 || blobs.Downloaded != 0 || len(blobs.Problems) != 1 ||
		!strings.Contains(blobs.Problems[0].Error(), "authentication") {
		t.Fatalf("accepted a truncated encrypted attachment: %+v, %v", blobs, err)
	}
	if _, err := os.Stat(filepath.Join(goDir, "blobs", rustDigest)); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("partial plaintext was published locally: %v", err)
	}
	if err := os.WriteFile(rustRemote, sealedRustBlob, 0600); err != nil {
		t.Fatal(err)
	}
	blobs, err = sealed.exchangeBlobs(t.Context(), db, local, 0)
	if err != nil || blobs.Waiting != 0 || blobs.Downloaded != 1 {
		t.Fatalf("encrypted attachment retry: %+v, %v", blobs, err)
	}
	if got := folderTestRead(t, filepath.Join(goDir, "blobs", rustDigest)); !bytes.Equal(got, rustBody) {
		t.Fatal("Go saved a different decrypted attachment")
	}
	goRemote := filepath.Join(vaultDir, sealed.physicalBlob(blobPath(goDigest)))
	assertEncryptedSyncFile(t, folderTestRead(t, goRemote), goBody[:128])
	if _, err := os.Stat(filepath.Join(vaultDir, blobPath(goDigest))); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("Go exposed the attachment digest as a remote name: %v", err)
	}
	rust(rustDir, "sync")
	if got := folderTestRead(t, filepath.Join(rustDir, "blobs", goDigest)); !bytes.Equal(got, goBody) {
		t.Fatal("Rust received a different decrypted attachment")
	}

	importSQL(t, db, `UPDATE meta SET value='1' WHERE key='snap_bytes'`)
	if _, err := sealed.exchangeRegisters(t.Context(), db, now); err != nil {
		t.Fatal(err)
	}
	snapshot := filepath.Join(vaultDir, "lists", "snap", folderBatchName(device, lastSeq+1))
	assertEncryptedSyncFile(t, folderTestRead(t, snapshot), []byte(goTitle))
	if _, err := os.Stat(logPath); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("encrypted compaction did not prune the log: %v", err)
	}
	fresh := t.TempDir()
	rust(fresh, config...)
	rust(fresh, "sync")
	if got := rust(fresh, "list"); got != "inbox\t\t"+goTitle+"\n" {
		t.Fatalf("fresh Rust device missed the Go encrypted snapshot: %q", got)
	}
}

func assertEncryptedSyncFile(t *testing.T, wire, plaintext []byte) {
	t.Helper()
	if !bytes.HasPrefix(wire, []byte("LSE1")) || bytes.Contains(wire, plaintext) {
		t.Fatal("expected an authenticated object without visible plaintext")
	}
}

func syncSealSequence(t *testing.T, db *sql.DB) uint64 {
	t.Helper()
	value := syncMergeText(t, db, `SELECT value FROM meta WHERE key='own_seq'`)
	seq, err := strconv.ParseUint(value, 10, 64)
	if err != nil {
		t.Fatal(err)
	}
	return seq
}
