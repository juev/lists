package main

import (
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/juev/lists/web/internal/syncwire"
)

func TestMergeRustFolderFiles(t *testing.T) {
	cli := os.Getenv("LISTS_RUST_READER")
	if cli == "" {
		t.Skip("set LISTS_RUST_READER to the compiled lists example")
	}
	sender, receiver, vault := t.TempDir(), t.TempDir(), t.TempDir()
	id := strings.TrimSpace(importRust(t, cli, sender, "add", "Исходная задача 🌿"))
	importRust(t, cli, sender, "note", id, "Original note")
	importRust(t, cli, sender, "folder", vault)
	importRust(t, cli, sender, "sync")
	db := openMergeTestStore(t, receiver)
	readFile := func(dir, pattern string) []byte {
		t.Helper()
		names, err := filepath.Glob(filepath.Join(vault, "lists", dir, pattern))
		if err != nil || len(names) != 1 {
			t.Fatalf("expected one Rust file %s/%s: %v, %v", dir, pattern, names, err)
		}
		body, err := os.ReadFile(names[0])
		if err != nil {
			t.Fatal(err)
		}
		return body
	}
	snapshot := readFile("snap", "*-0000000001.jsonl")
	batch, err := syncwire.Decode(snapshot)
	if err != nil {
		t.Fatal(err)
	}
	device := batch.Header.Device
	if n, err := mergeSyncFile(t.Context(), db, device, 1, true, snapshot); err != nil || n == 0 {
		t.Fatalf("merge Rust snapshot: %d, %v", n, err)
	}
	if got := syncMergeText(t, db, `SELECT title || ':' || notes FROM tasks WHERE id=?`, id); got != "Исходная задача 🌿:Original note" {
		t.Fatalf("snapshot did not reach the task view: %s", got)
	}

	importRust(t, cli, sender, "note", id, "Changed in Rust")
	importRust(t, cli, sender, "sync")
	body := readFile("log", device+"-0000000002.jsonl")
	if _, err := mergeSyncFile(t.Context(), db, device, 2, false, body[:len(body)-1]); err == nil {
		t.Fatal("accepted a truncated Rust log")
	}
	importSQL(t, db, `CREATE TRIGGER reject_sync_cursor BEFORE INSERT ON peers
		WHEN NEW.seq=2 BEGIN SELECT RAISE(ABORT, 'cursor refused'); END`)
	if _, err := mergeSyncFile(t.Context(), db, device, 2, false, body); err == nil || !strings.Contains(err.Error(), "cursor refused") {
		t.Fatalf("expected failure after projecting changes: %v", err)
	}
	if got := syncMergeText(t, db, `SELECT value FROM fields WHERE kind='task' AND id=? AND field='notes'`, id); got != `"Original note"` {
		t.Fatalf("failed transaction did not roll back the register: %s", got)
	}
	if got := syncMergeText(t, db, `SELECT notes FROM tasks WHERE id=?`, id); got != "Original note" {
		t.Fatalf("failed transaction did not roll back the task projection: %s", got)
	}
	if got := syncMergeText(t, db, `SELECT seq FROM peers WHERE device=?`, device); got != "1" {
		t.Fatalf("accepted partial or rolled-back log: cursor %s", got)
	}
	importSQL(t, db, `DROP TRIGGER reject_sync_cursor`)
	for _, want := range []int{1, 0} {
		if n, err := mergeSyncFile(t.Context(), db, device, 2, false, body); n != want || err != nil {
			t.Fatalf("merge Rust log: %d, %v; want %d", n, err, want)
		}
	}
	if got := syncMergeText(t, db, `SELECT seq FROM peers WHERE device=?`, device); got != "2" {
		t.Fatalf("retry did not advance the cursor: %s", got)
	}
	if got := importRust(t, cli, receiver, "note", id); got != "\"Changed in Rust\"\n" {
		t.Fatalf("Rust reopening the Go database saw %q", got)
	}
}

func TestMergeSyncSnapshotCoversGapsAndProjectsRegisters(t *testing.T) {
	db := openMergeTestStore(t, t.TempDir())
	const a, b, c = "aaaaaaaaaaaa", "bbbbbbbbbbbb", "cccccccccccc"
	local := syncMergeText(t, db, `SELECT value FROM meta WHERE key='device'`)
	importSQL(t, db, `INSERT INTO peers(device,seq) VALUES (?,5)`, b)
	importSQL(t, db, `INSERT INTO blobs_uploaded(sha256) VALUES ('cached')`)
	importSQL(t, db, `INSERT INTO fields(kind,id,field,value,stamp,dirty) VALUES
		('task','child','title','"Unsynced title"',?,1),
		('task','child','notes','"Unsynced note"',?,1)`, "000000000002-0000-"+local, "000000000001-0000-"+local)
	change := func(kind, id, field, value string, tick int) syncwire.Change {
		return syncwire.Change{Kind: kind, ID: id, Field: field, Value: []byte(value), Stamp: fmt.Sprintf("%012x-0000-%s", tick, a)}
	}
	enter := func(device string, seq uint64, snapshot bool, covers map[string]uint64, changes ...syncwire.Change) (int, error) {
		t.Helper()
		body, err := syncwire.Encode(syncwire.Batch{
			Header:  syncwire.Header{Version: syncwire.Format, Device: device, Seq: seq, Covers: covers, Count: len(changes)},
			Changes: changes,
		})
		if err != nil {
			t.Fatal(err)
		}
		return mergeSyncFile(t.Context(), db, device, seq, snapshot, body)
	}
	changes := []syncwire.Change{
		change("task", "child", "parent", `"parent"`, 3),
		change("task", "parent", "parent", `"child"`, 4),
		change("task", "parent", "list", `"work"`, 4),
		change("task", "child", "due", `"2026-12-11"`, 4),
		change("task", "child", "title", `"Older title"`, 1),
		change("task", "child", "notes", `null`, 4),
		change("task", "child", "tag:работа", `true`, 4),
		change("task", "child", "tag:"+strings.Repeat("я", 99), `true`, 4),
		change("list", "work", "name", `"Work"`, 4),
		change("list", "inbox", "deleted", `true`, 4),
		change("filter", "saved", "name", `"Saved"`, 4),
		change("attachment", "att", "sha256", `"invalid"`, 4),
		change("attachment", "att", "task", `"child"`, 4),
		change("blob", "cached", "gone", `true`, 4),
		change("future", "id", "field", `{"unknown":true}`, 4),
		{Kind: "task", ID: "parent", Field: "title", Value: []byte(`"Bad stamp"`), Stamp: "bad"},
	}
	if _, err := enter(a, 2, false, nil, changes...); err == nil {
		t.Fatal("skipped over a missing log")
	}
	if got := syncMergeText(t, db, `SELECT count(*) FROM tasks`); got != "0" {
		t.Fatalf("merge projected a log beyond the gap: %s", got)
	}
	if n, err := enter(a, 8, true, map[string]uint64{a: 7, b: 4, c: 6, local: 99}, changes...); n != 13 || err != nil {
		t.Fatalf("merge snapshot after gap: %d, %v", n, err)
	}
	for _, check := range []struct{ query, want string }{
		{`SELECT group_concat(seq,',') FROM (SELECT seq FROM peers ORDER BY device)`, "8,5,6"},
		{`SELECT title || ':' || notes || ':' || eff_parent || ':' || eff_list || ':' || due FROM tasks WHERE id='child'`, "Unsynced title::parent:work:2026-12-11"},
		{`SELECT parent_id || ':' || coalesce(eff_parent,'') FROM tasks WHERE id='parent'`, "child:"},
		{`SELECT group_concat(field || '=' || dirty,',') FROM (SELECT field,dirty FROM fields WHERE kind='task' AND id='child' AND field IN ('notes','title') ORDER BY field)`, "notes=0,title=1"},
		{`SELECT group_concat(tag) FROM task_tags`, "работа"},
		{`SELECT deleted FROM lists WHERE id='inbox'`, "0"},
		{`SELECT name FROM filters WHERE id='saved'`, "Saved"},
		{`SELECT task_id || ':' || sha256 FROM attachments WHERE id='att'`, "child:"},
		{`SELECT count(*) FROM blobs_uploaded`, "0"},
		{`SELECT value FROM fields WHERE kind='future'`, `{"unknown":true}`},
		{`SELECT value FROM meta WHERE key='tidy_hold'`, "1"},
	} {
		if got := syncMergeText(t, db, check.query); got != check.want {
			t.Errorf("%s: got %q; want %q", check.query, got, check.want)
		}
	}
	if n, err := enter(c, 6, false, nil, change("task", "child", "title", `"Already covered"`, 10)); n != 0 || err != nil {
		t.Fatalf("snapshot-covered log was merged: %d, %v", n, err)
	}
	if n, err := enter(a, 9, false, nil, change("task", "parent", "project", `true`, 10)); n != 1 || err != nil {
		t.Fatalf("cannot continue after the snapshot: %d, %v", n, err)
	}
	if got := syncMergeText(t, db, `SELECT due FROM tasks WHERE id='child'`); got != "2026-12-11" {
		t.Fatalf("project child lost its due date: %s", got)
	}
}

func TestMergeSyncRejectsMismatchedFilesAndRollsBackSnapshotCoverage(t *testing.T) {
	db := openMergeTestStore(t, t.TempDir())
	const origin, covered = "aaaaaaaaaaaa", "bbbbbbbbbbbb"
	body, err := syncwire.Encode(syncwire.Batch{
		Header: syncwire.Header{Version: syncwire.Format, Device: origin, Seq: 9, Count: 1, Covers: map[string]uint64{covered: 5}},
		Changes: []syncwire.Change{
			{Kind: "task", ID: "remote", Field: "title", Value: []byte(`"Remote"`), Stamp: "000000000001-0000-" + origin},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, file := range []struct {
		device   string
		seq      uint64
		snapshot bool
	}{
		{covered, 9, true},
		{origin, 8, true},
		{origin, 9, false},
	} {
		if _, err := mergeSyncFile(t.Context(), db, file.device, file.seq, file.snapshot, body); err == nil {
			t.Errorf("accepted mismatched file %+v", file)
		}
	}
	importSQL(t, db, `CREATE TRIGGER reject_snapshot_coverage BEFORE INSERT ON peers
		WHEN NEW.seq=5 BEGIN SELECT RAISE(ABORT, 'coverage refused'); END`)
	if _, err := mergeSyncFile(t.Context(), db, origin, 9, true, body); err == nil || !strings.Contains(err.Error(), "coverage refused") {
		t.Fatalf("expected the coverage cursor to fail: %v", err)
	}
	for _, query := range []string{
		`SELECT count(*) FROM peers`,
		`SELECT count(*) FROM fields WHERE id='remote'`,
		`SELECT count(*) FROM tasks WHERE id='remote'`,
		`SELECT count(*) FROM meta WHERE key='tidy_hold'`,
	} {
		if got := syncMergeText(t, db, query); got != "0" {
			t.Errorf("failed snapshot left state behind: %s = %s", query, got)
		}
	}
}

func openMergeTestStore(t *testing.T, dir string) *sql.DB {
	t.Helper()
	db, err := openServerStore(t.Context(), dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	return db
}

func syncMergeText(t *testing.T, db *sql.DB, query string, args ...any) string {
	t.Helper()
	var got string
	if err := db.QueryRowContext(t.Context(), query, args...).Scan(&got); err != nil {
		t.Fatal(err)
	}
	return got
}
