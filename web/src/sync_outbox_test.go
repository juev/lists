package main

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/juev/lists/web/internal/store"
	"github.com/juev/lists/web/internal/syncwire"
)

func TestGoOutboxResumesAnUnfinishedRustUpload(t *testing.T) {
	cli := os.Getenv("LISTS_RUST_READER")
	if cli == "" {
		t.Skip("set LISTS_RUST_READER to the compiled lists example")
	}
	ctx := t.Context()
	run := func(dir string, args ...string) (string, error) {
		out, err := exec.CommandContext(ctx, cli, append([]string{dir}, args...)...).CombinedOutput()
		return string(out), err
	}
	mustRun := func(dir string, args ...string) string {
		t.Helper()
		out, err := run(dir, args...)
		if err != nil {
			t.Fatalf("Rust %s: %v: %s", args[0], err, out)
		}
		return out
	}
	scratch := t.TempDir()
	sender := filepath.Join(scratch, "sender")
	receiver := filepath.Join(scratch, "receiver")
	vault := filepath.Join(scratch, "vault")
	if err := os.Mkdir(vault, 0700); err != nil {
		t.Fatal(err)
	}
	id := strings.TrimSpace(mustRun(sender, "add", "Outbox transfer"))
	mustRun(sender, "folder", vault)
	mustRun(sender, "sync")
	mustRun(receiver, "folder", vault)
	mustRun(receiver, "sync")
	tab := func(db *sql.DB, sqlText string) string {
		t.Helper()
		var value string
		if err := db.QueryRowContext(ctx, sqlText).Scan(&value); err != nil {
			t.Fatal(err)
		}
		return value
	}
	db, err := openExistingStore(ctx, sender)
	if err != nil {
		t.Fatal(err)
	}
	device := tab(db, `SELECT value FROM meta WHERE key='device'`)
	if seq := tab(db, `SELECT value FROM meta WHERE key='own_seq'`); seq != "1" {
		t.Fatalf("unexpected sequence from initial Rust snapshot: %s", seq)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	const note = "Rust edit waiting in the outbox"
	mustRun(sender, "note", id, note)
	logPath := func(sequence uint64) string {
		return filepath.Join(vault, "lists", "log", fmt.Sprintf("%s-%010d.jsonl", device, sequence))
	}
	if err := os.Mkdir(logPath(2), 0700); err != nil {
		t.Fatal(err)
	}
	if out, err := run(sender, "sync"); err == nil {
		t.Fatalf("Rust upload succeeded despite the conflicting directory: %s", out)
	}
	if err := os.Remove(logPath(2)); err != nil {
		t.Fatal(err)
	}
	db, err = openExistingStore(ctx, sender)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	var rustBody []byte
	var pending int
	if err := db.QueryRowContext(ctx, `SELECT body,changes FROM outbox WHERE seq=2`).Scan(&rustBody, &pending); err != nil {
		t.Fatalf("the failing Rust upload did not leave its outbox: %v", err)
	}
	if len(rustBody) == 0 || pending != 1 {
		t.Fatalf("unexpected Rust outbox: %d bytes, %d changes", len(rustBody), pending)
	}
	const title = "Go edit since the interrupted upload"
	if err := renameTask(ctx, db, id, title, time.Now()); err != nil {
		t.Fatal(err)
	}

	var sequences []uint64
	unconfirmed := errors.New("publication completed but confirmation was lost")
	publish := func(_ context.Context, gotDevice string, seq uint64, body []byte) error {
		if gotDevice != device || (seq != 2 && seq != 3) {
			t.Fatalf("wrong destination for outbox: device %q, seq %d", gotDevice, seq)
		}
		sequences = append(sequences, seq)
		if seq == 2 && !bytes.Equal(body, rustBody) {
			t.Fatal("Go changed the Rust outbox bytes")
		}
		file, err := os.OpenFile(logPath(seq), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if errors.Is(err, os.ErrExist) {
			stored, err := os.ReadFile(logPath(seq))
			if err != nil || !bytes.Equal(stored, body) {
				t.Fatalf("Go tried to replace an immutable log: %v", err)
			}
			return nil
		}
		if err != nil {
			t.Fatal(err)
		}
		_, err = file.Write(body)
		if err := errors.Join(err, file.Close()); err != nil {
			t.Fatal(err)
		}
		if len(sequences) == 1 {
			return unconfirmed
		}
		return nil
	}
	if count, err := store.PushOutbox(ctx, db, publish); count != 0 || !errors.Is(err, unconfirmed) {
		t.Fatalf("Go confirmed an interrupted upload: count=%d, error=%v", count, err)
	}
	if got := tab(db, `SELECT count(*) FROM outbox`); got != "2" {
		t.Fatalf("failed publication lost the queued registers: %s entries", got)
	}
	if got := tab(db, `SELECT value FROM meta WHERE key='own_seq'`); got != "3" {
		t.Fatalf("new edit did not continue the Rust counter: %s", got)
	}
	if got := tab(db, `SELECT count(*) FROM fields WHERE dirty=1`); got != "0" {
		t.Fatalf("freezing the new log left dirty registers: %s", got)
	}

	if _, err := db.ExecContext(ctx, `CREATE TRIGGER reject_log_size BEFORE INSERT ON meta
		WHEN NEW.key='log_bytes' BEGIN SELECT RAISE(ABORT, 'log size refused'); END`); err != nil {
		t.Fatal(err)
	}
	if count, err := store.PushOutbox(ctx, db, publish); count != 0 || err == nil || !strings.Contains(err.Error(), "log size refused") {
		t.Fatalf("Go confirmed a log without recording its size: count=%d, error=%v", count, err)
	}
	if got := tab(db, `SELECT count(*) FROM outbox`); got != "2" {
		t.Fatalf("failed acknowledgement deleted an outbox entry: %s entries", got)
	}
	if _, err := db.ExecContext(ctx, `DROP TRIGGER reject_log_size`); err != nil {
		t.Fatal(err)
	}

	if count, err := store.PushOutbox(ctx, db, publish); count != 2 || err != nil {
		t.Fatalf("Go retry failed: count=%d, error=%v", count, err)
	}
	if fmt.Sprint(sequences) != "[2 2 2 3]" {
		t.Fatalf("unexpected publication order: %v", sequences)
	}
	if got := tab(db, `SELECT count(*) FROM outbox`); got != "0" {
		t.Fatalf("confirmed uploads were left in the outbox: %s entries", got)
	}
	newBody, err := os.ReadFile(logPath(3))
	if err != nil {
		t.Fatal(err)
	}
	batch, err := syncwire.Decode(newBody)
	if err != nil || batch.Header.Seq != 3 || len(batch.Changes) != 1 || string(batch.Changes[0].Value) != `"`+title+`"` {
		t.Fatalf("invalid Go log: %+v, %v", batch, err)
	}
	if bytes := tab(db, `SELECT value FROM meta WHERE key='log_bytes'`); bytes != fmt.Sprint(len(rustBody)+len(newBody)) {
		t.Fatalf("retry counted published bytes incorrectly: %s", bytes)
	}
	if report := mustRun(receiver, "sync"); !strings.Contains(report, "pulled: 2, pushed: 0") {
		t.Fatalf("Rust did not apply both edits: %s", report)
	}
	if got := mustRun(receiver, "list"); got != "inbox\t\t"+title+"\n" {
		t.Fatalf("Rust did not apply the Go title: %q", got)
	}
	if got := mustRun(receiver, "note", id); got != `"`+note+`"`+"\n" {
		t.Fatalf("Rust did not apply its resumed note: %q", got)
	}
	t.Log("Go preserved the pending Rust log, retried it after an unconfirmed upload and a rejected acknowledgement, and continued at sequence 3")
}
