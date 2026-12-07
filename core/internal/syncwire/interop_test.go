package syncwire

import (
	"encoding/json"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/juev/lists/core/internal/folder"
	"github.com/juev/lists/core/internal/hlc"
	"github.com/juev/lists/core/internal/registers"
)

func TestRustFolderWire(t *testing.T) {
	reader, demo := os.Getenv("LISTS_RUST_READER"), os.Getenv("LISTS_RUST_DEMO")
	if reader == "" || demo == "" {
		t.Skip("set LISTS_RUST_READER and LISTS_RUST_DEMO to the compiled Rust examples")
	}
	run := func(command string, args ...string) string {
		t.Helper()
		out, err := exec.Command(command, args...).CombinedOutput()
		if err != nil {
			t.Fatalf("%s: %v\n%s", filepath.Base(command), err, out)
		}
		return string(out)
	}
	scratch := t.TempDir()
	a, b, remote := filepath.Join(scratch, "a"), filepath.Join(scratch, "b"), filepath.Join(scratch, "remote")
	for _, p := range []string{a, b, remote} {
		if err := os.Mkdir(p, 0700); err != nil {
			t.Fatal(err)
		}
	}
	run(demo, a)
	for _, device := range []string{a, b} {
		run(reader, device, "folder", remote)
		run(reader, device, "sync")
	}
	before := run(reader, b, "list")
	root, err := os.OpenRoot(remote)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	transport := folder.Store{Root: root}
	var paths []string
	for _, dir := range []string{"lists/log", "lists/snap"} {
		names, err := transport.List(dir)
		if err != nil {
			t.Fatal(err)
		}
		for _, name := range names {
			if strings.HasSuffix(name, ".jsonl") {
				paths = append(paths, path.Join(dir, name))
			}
		}
	}
	if len(paths) == 0 {
		t.Fatal("no Rust log or snapshot fixtures")
	}
	var title registers.Change
	var last string
	const goDevice = "aaaaaaaaaaaa"
	for _, name := range paths {
		data, err := transport.Get(name)
		if err != nil {
			t.Fatal(err)
		}
		batch, err := Decode(data)
		if err != nil {
			t.Fatal(err)
		}
		if batch.Header.Device == goDevice {
			t.Fatal("fixture used the Go writer's device id")
		}
		for _, c := range batch.Changes {
			last = max(last, c.Stamp)
			if c.Kind == "task" && c.Field == "title" && string(c.Value) == `"Квартальный отчёт"` {
				title = c
			}
		}
	}
	if title.ID == "" || !hlc.Valid(last) {
		t.Fatal("Go did not read the original Rust title and clock")
	}
	clock := hlc.New(goDevice, last)
	title.Stamp = clock.Tick(0)
	title.Value = json.RawMessage(`"Квартальный отчёт — Go wire"`)
	payload, err := Encode(Batch{Header: Header{Version: 2, Device: goDevice, Seq: 1, Count: 1}, Changes: []registers.Change{title}})
	if err != nil {
		t.Fatal(err)
	}
	if err := transport.Publish("lists/log/"+goDevice+"-0000000001.jsonl", payload); err != nil {
		t.Fatal(err)
	}
	report := run(reader, b, "sync")
	if !strings.Contains(report, "pulled: 1, pushed: 0") {
		t.Fatalf("Rust did not pull exactly one Go change: %s", report)
	}
	expected := strings.Split(strings.Replace(before, "\tКвартальный отчёт\n", "\tКвартальный отчёт — Go wire\n", 1), "\n")
	actual := strings.Split(run(reader, b, "list"), "\n")
	slices.Sort(expected)
	slices.Sort(actual)
	if !slices.Equal(actual, expected) || !slices.ContainsFunc(actual, func(line string) bool {
		return strings.HasSuffix(line, "\tКвартальный отчёт — Go wire")
	}) {
		t.Fatal("Rust task list did not reflect exactly the Go wire rename")
	}
}
