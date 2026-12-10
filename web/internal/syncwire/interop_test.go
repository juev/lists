package syncwire

import (
	"bytes"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/juev/lists/web/internal/hlc"
)

func TestRustFolderSnapshotAndGoLog(t *testing.T) {
	cli := os.Getenv("LISTS_RUST_READER")
	if cli == "" {
		t.Skip("set LISTS_RUST_READER to the compiled lists example")
	}
	run := func(dir string, args ...string) string {
		t.Helper()
		out, err := exec.CommandContext(t.Context(), cli, append([]string{dir}, args...)...).CombinedOutput()
		if err != nil {
			t.Fatalf("Rust %s: %v: %s", args[0], err, out)
		}
		return string(out)
	}
	scratch := t.TempDir()
	sender := filepath.Join(scratch, "sender")
	receiver := filepath.Join(scratch, "receiver")
	vault := filepath.Join(scratch, "vault")
	if err := os.Mkdir(vault, 0700); err != nil {
		t.Fatal(err)
	}
	const title = "Квартальный отчёт 🌿"
	id := strings.TrimSpace(run(sender, "add", title))
	run(sender, "note", id, "Original note")
	run(sender, "folder", vault)
	run(sender, "sync")
	files, err := filepath.Glob(filepath.Join(vault, "lists", "snap", "*.jsonl"))
	if err != nil || len(files) != 1 {
		t.Fatalf("expected one Rust snapshot: %v, %v", files, err)
	}
	raw, err := os.ReadFile(files[0])
	if err != nil || !bytes.HasPrefix(raw, []byte{0x1f, 0x8b}) {
		t.Fatalf("expected a gzip snapshot: %v", err)
	}
	snapshot, err := Decode(raw)
	if err != nil || snapshot.Header.Version != Format || snapshot.Header.Seq != 1 {
		t.Fatalf("Rust snapshot header: %+v, %v", snapshot.Header, err)
	}
	const goDevice = "aaaaaaaaaaaa"
	if snapshot.Header.Device == goDevice {
		t.Fatal("Rust snapshot reused the Go device ID")
	}
	var last string
	found := false
	for _, change := range snapshot.Changes {
		last = max(last, change.Stamp)
		if change.Kind == "task" && change.ID == id && change.Field == "title" {
			found = string(change.Value) == `"`+title+`"`
		}
	}
	if !found || !hlc.Valid(last) {
		t.Fatal("Go did not find the Rust title and its clock in the snapshot")
	}
	run(receiver, "folder", vault)
	run(receiver, "sync")
	if got := run(receiver, "list"); got != "inbox\t\t"+title+"\n" {
		t.Fatalf("Rust receiver did not get the initial task: %q", got)
	}

	clock := hlc.New(goDevice, last)
	const renamed = "Обновлённый отчёт <Go>"
	log, err := Encode(Batch{
		Header: Header{Version: Format, Device: goDevice, Seq: 1, Count: 2},
		Changes: []Change{
			{Kind: "task", ID: id, Field: "title", Value: []byte(`"` + renamed + `"`), Stamp: clock.Tick(0)},
			{Kind: "task", ID: id, Field: "notes", Value: []byte("null"), Stamp: clock.Tick(0)},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(vault, "lists", "log", goDevice+"-0000000001.jsonl")
	if err := os.WriteFile(path, log[:len(log)-1], 0600); err != nil {
		t.Fatal(err)
	}
	if report := run(receiver, "sync"); !strings.Contains(report, "pulled: 0, pushed: 0") {
		t.Fatalf("Rust accepted an unfinished Go log: %s", report)
	}
	if note := run(receiver, "note", id); note != "\"Original note\"\n" {
		t.Fatalf("unfinished batch changed the Rust note: %q", note)
	}

	if err := os.WriteFile(path, log, 0600); err != nil {
		t.Fatal(err)
	}
	report := run(receiver, "sync")
	if !strings.Contains(report, "pulled: 2, pushed: 0") {
		t.Fatalf("Rust did not apply exactly the two Go registers on retry: %s", report)
	}
	if got := run(receiver, "list"); got != "inbox\t\t"+renamed+"\n" {
		t.Fatalf("Go log did not update only the expected Rust task: %q", got)
	}
	if note := run(receiver, "note", id); note != "\"\"\n" {
		t.Fatalf("Go log did not clear the Rust note: %q", note)
	}
	if report := run(receiver, "sync"); !strings.Contains(report, "pulled: 0, pushed: 0") {
		t.Fatalf("Rust did not persist its cursor past the Go log: %s", report)
	}
	t.Log("Go read a compressed Rust snapshot; Rust refused the unfinished log and then applied both Go registers once")
}
