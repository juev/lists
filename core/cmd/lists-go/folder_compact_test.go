package main

import (
	"bytes"
	"compress/gzip"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestCLIFolderCompactsBeforeRemovingCoveredLogs(t *testing.T) {
	reader := os.Getenv("LISTS_RUST_READER")
	if reader == "" {
		t.Skip("set LISTS_RUST_READER to the compiled Rust example")
	}
	ctx := t.Context()
	candidate, remote, legacy := filepath.Join(t.TempDir(), "fresh"), t.TempDir(), t.TempDir()
	goCLI := func(args ...string) string {
		t.Helper()
		var out bytes.Buffer
		if err := run(ctx, &out, args); err != nil {
			t.Fatal(err)
		}
		return out.String()
	}
	goCLI("folder-init", remote)
	goCLI(candidate, "init")
	id := strings.TrimSpace(goCLI(candidate, "add", "inbox", "Before compaction"))
	goCLI(candidate, "folder-exchange", remote)
	goCLI(candidate, "rename", id, "After compaction")
	if err := run(ctx, io.Discard, []string{candidate, "folder-compact", remote}); err == nil || !strings.Contains(err.Error(), "all changes published") {
		t.Fatalf("compaction did not refuse an unsent edit: %v", err)
	}
	goCLI(candidate, "folder-exchange", remote)
	logDir := filepath.Join(remote, "lists", "log")
	logs, err := filepath.Glob(filepath.Join(logDir, "*.jsonl"))
	if err != nil || len(logs) != 2 {
		t.Fatalf("fixture must publish two logs: %v %v", logs, err)
	}
	seqName := strings.TrimSuffix(filepath.Base(logs[1]), ".jsonl")
	// Block the marker name after the snapshot is written. Neither original log may be removed.
	mark := filepath.Join(logDir, seqName+".snap")
	if err := os.Mkdir(mark, 0700); err != nil {
		t.Fatal(err)
	}
	if err := run(ctx, io.Discard, []string{candidate, "folder-compact", remote}); err == nil {
		t.Fatal("compaction ignored the failed marker write")
	}
	snapshot := filepath.Join(remote, "lists", "snap", seqName+".jsonl")
	body, err := os.ReadFile(snapshot)
	if err != nil {
		t.Fatalf("snapshot was not published before the failed marker: %v", err)
	}
	for _, log := range logs {
		if _, err := os.Stat(log); err != nil {
			t.Fatalf("failed marker write did not preserve %s: %v", log, err)
		}
	}
	if err := os.Remove(mark); err != nil {
		t.Fatal(err)
	}
	goCLI(candidate, "folder-compact", remote)
	if got, err := os.ReadFile(snapshot); err != nil || !bytes.Equal(body, got) {
		t.Fatalf("recovery did not preserve the snapshot bytes: %v", err)
	}
	for _, log := range logs {
		if _, err := os.Stat(log); !os.IsNotExist(err) {
			t.Fatalf("covered log was not removed: %s %v", log, err)
		}
	}
	z, err := gzip.NewReader(bytes.NewReader(body))
	if err != nil {
		t.Fatalf("snapshot is not gzip: %v", err)
	}
	z.Close()
	for _, args := range [][]string{{"folder", remote}, {"sync"}, {"list"}} {
		out, err := exec.Command(reader, append([]string{legacy}, args...)...).CombinedOutput()
		if err != nil || (args[0] == "list" && string(out) != "inbox\t\tAfter compaction\n") {
			t.Fatalf("Rust %s after compaction: %q %v", args[0], out, err)
		}
	}
}
