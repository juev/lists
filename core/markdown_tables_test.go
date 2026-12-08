package core

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"testing"
)

func TestMarkdownTablesMatchesRust(t *testing.T) {
	reader := os.Getenv("LISTS_RUST_MARKDOWN")
	if reader == "" {
		t.Skip("set LISTS_RUST_MARKDOWN to the Rust Markdown example")
	}
	notes := []string{
		"до\n\nимя | 😀 длинная ячейка | c\n:-- | :-: | --:\n**ж** | два |\nодна\n| a | b | c | лишняя |\n\nпосле",
		"- пункт\n\n  | a | b |\n  |---|---|\n  | 1 |   |\n> | q | w |\n> |---|---|\n> | 1 | 2 |",
		"😀\r\n\r\n| a | b |\r\n|---|---|\r\n| α\\|β | `a\\|b` |   \r\n",
		"| a | b |\n|---|---|\n\n| x | y |\n|:-:|--:|",
		"\n```\n| a | b |\n|---|---|\n```\n\n| broken | header |\n|-|",
	}
	body, err := json.Marshal(notes)
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.CommandContext(t.Context(), reader, "tables")
	cmd.Stdin = bytes.NewReader(body)
	out, err := cmd.Output()
	if err != nil {
		t.Fatal(err)
	}
	var want [][]MarkdownTable
	if err := json.Unmarshal(out, &want); err != nil || len(want) != len(notes) {
		t.Fatalf("invalid Rust result %s: %v", out, err)
	}
	for i, count := range []int{1, 2, 1, 2, 0} {
		if len(want[i]) != count {
			t.Fatalf("Rust fixture %d contains %d tables, want %d", i, len(want[i]), count)
		}
		got, err := json.Marshal(MarkdownTables(notes[i]))
		if err != nil {
			t.Fatal(err)
		}
		expected, err := json.Marshal(want[i])
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(got, expected) {
			t.Errorf("note %d:\nGo:   %s\nRust: %s", i, got, expected)
		}
	}
}
