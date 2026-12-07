package main

import (
	"bytes"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func TestGoWritesRoundTripThroughRustFolderSync(t *testing.T) {
	reader, demo := os.Getenv("LISTS_RUST_READER"), os.Getenv("LISTS_RUST_DEMO")
	if reader == "" || demo == "" {
		t.Skip("set LISTS_RUST_READER and LISTS_RUST_DEMO to the compiled Rust examples")
	}
	runRust := func(binary string, args ...string) string {
		t.Helper()
		out, err := exec.Command(binary, args...).CombinedOutput()
		if err != nil {
			t.Fatalf("%s: %v\n%s", filepath.Base(binary), err, out)
		}
		return string(out)
	}
	a, b, folder := t.TempDir(), t.TempDir(), t.TempDir()
	runRust(demo, a)
	for _, data := range []string{a, b} {
		runRust(reader, data, "folder", folder)
		runRust(reader, data, "sync")
	}
	const title = "Go creation through folder sync"
	var out bytes.Buffer
	if err := run(t.Context(), &out, []string{a, "add", "inbox", title}); err != nil {
		t.Fatal(err)
	}
	id := strings.TrimSuffix(out.String(), "\n")
	const fromGo = "Notes written by Go"
	if err := run(t.Context(), io.Discard, []string{a, "note", id, fromGo}); err != nil {
		t.Fatal(err)
	}
	if before := runRust(reader, b, "list"); strings.Contains(before, title) {
		t.Fatal("target already contained the new task before sync")
	}
	runRust(reader, a, "sync")
	runRust(reader, b, "sync")
	if got := runRust(reader, b, "list"); strings.Count(got, "\t"+title+"\n") != 1 {
		t.Fatalf("expected exactly one Go-created task after Rust folder pull:\n%s", got)
	}
	if got := runRust(reader, b, "note", id); got != strconv.Quote(fromGo)+"\n" {
		t.Fatalf("Go notes not readable on the Rust peer: %s", got)
	}
	const fromRust = "Notes updated by Rust"
	runRust(reader, b, "note", id, fromRust)
	runRust(reader, b, "sync")
	runRust(reader, a, "sync")
	out.Reset()
	if err := run(t.Context(), &out, []string{a, "list-json"}); err != nil {
		t.Fatal(err)
	}
	var rows []struct{ ID, Title, Notes string }
	if err := json.Unmarshal(out.Bytes(), &rows); err != nil {
		t.Fatal(err)
	}
	matches := 0
	for _, row := range rows {
		if row.ID == id {
			matches++
			if row.Title != title || row.Notes != fromRust {
				t.Fatalf("Go did not read the Rust peer's update: %+v", row)
			}
		}
	}
	if matches != 1 {
		t.Fatalf("Go task appeared %d times after the round trip", matches)
	}
}
