package main

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestCLIExportJSONMatchesRust(t *testing.T) {
	reader, demo := os.Getenv("LISTS_RUST_READER"), os.Getenv("LISTS_RUST_DEMO")
	if reader == "" || demo == "" {
		t.Skip("set LISTS_RUST_READER and LISTS_RUST_DEMO to the compiled Rust examples")
	}
	dir := t.TempDir()
	cmd := exec.Command(demo, dir)
	cmd.Env = append(cmd.Environ(), "TMPDIR="+t.TempDir())
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("Rust demo: %v\n%s", err, out)
	}
	decode := func(data []byte) map[string]any {
		t.Helper()
		dec := json.NewDecoder(bytes.NewReader(data))
		dec.UseNumber()
		var obj map[string]any
		if err := dec.Decode(&obj); err != nil {
			t.Fatal(err)
		}
		if s, ok := obj["exported"].(string); !ok || len(s) != len("2006-01-02T15:04") {
			t.Fatal("invalid export time")
		}
		delete(obj, "exported")
		return obj
	}
	for _, filter := range [][]string{nil, {"inbox"}} {
		path := filepath.Join(t.TempDir(), "rust.json")
		if out, err := exec.Command(reader, append([]string{dir, "export-json", path}, filter...)...).CombinedOutput(); err != nil {
			t.Fatalf("Rust export: %v\n%s", err, out)
		}
		reference, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		var out bytes.Buffer
		if err := run(t.Context(), &out, append([]string{dir, "export-json"}, filter...)); err != nil {
			t.Fatal(err)
		}
		want, got := decode(reference), decode(out.Bytes())
		for field, expected := range want {
			if !reflect.DeepEqual(got[field], expected) {
				t.Fatalf("Go JSON export %v differs at %s\ngot  %v\nwant %v", filter, field, got[field], expected)
			}
		}
		if len(got) != len(want) {
			t.Fatal("Go JSON export adds unknown fields")
		}
		if len(filter) == 0 {
			if len(want["lists"].([]any)) < 2 || len(want["filters"].([]any)) == 0 {
				t.Fatal("reference fixture does not cover lists and saved filters")
			}
			var attachments, repeats, subtasks int
			for _, raw := range want["tasks"].([]any) {
				task := raw.(map[string]any)
				attachments += len(task["attachments"].([]any))
				if task["repeat"] != nil {
					repeats++
				}
				if task["parent"] != nil {
					subtasks++
				}
			}
			if attachments == 0 || repeats == 0 || subtasks == 0 {
				t.Fatal("reference fixture does not cover attachments, repeats and subtasks")
			}
		}
	}
	var out bytes.Buffer
	if err := run(t.Context(), &out, []string{dir, "export-json", "missing-list"}); err == nil || out.Len() != 0 {
		t.Fatalf("nonexistent list was exported: %v", err)
	}
}

func TestCLIExportMarkdownMatchesRust(t *testing.T) {
	reader, demo := os.Getenv("LISTS_RUST_READER"), os.Getenv("LISTS_RUST_DEMO")
	if reader == "" || demo == "" {
		t.Skip("set LISTS_RUST_READER and LISTS_RUST_DEMO to the compiled Rust examples")
	}
	dir := t.TempDir()
	cmd := exec.Command(demo, dir)
	cmd.Env = append(cmd.Environ(), "TMPDIR="+t.TempDir())
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("Rust demo: %v\n%s", err, out)
	}
	for _, opts := range [][]string{nil, {"inbox"}, {"missing-list"}} {
		file := filepath.Join(t.TempDir(), "rust.md")
		if out, err := exec.Command(reader, append([]string{dir, "export-markdown", file}, opts...)...).CombinedOutput(); err != nil {
			t.Fatalf("Rust export: %v\n%s", err, out)
		}
		want, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		var got bytes.Buffer
		if err := run(t.Context(), &got, append([]string{dir, "export-markdown"}, opts...)); err != nil {
			t.Fatal(err)
		}
		stripDate := func(text string) string {
			t.Helper()
			header, body, ok := strings.Cut(text, "\n")
			if !ok || !strings.HasPrefix(header, "# Lists, ") || len(header) != len("# Lists, 2006-01-02") {
				t.Fatalf("invalid export header: %q", header)
			}
			return body
		}
		if stripDate(got.String()) != stripDate(string(want)) {
			t.Fatalf("Go Markdown export %v differs from Rust\ngot:\n%s\nwant:\n%s", opts, &got, want)
		}
		if len(opts) == 0 {
			for _, needle := range []string{"## Inbox", "  - [ ]", "attachment", "priority", "every "} {
				if !bytes.Contains(want, []byte(needle)) {
					t.Fatalf("missing Markdown fixture coverage for %q", needle)
				}
			}
		}
	}
}
