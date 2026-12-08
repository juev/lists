package core

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"reflect"
	"strings"
	"testing"
	"unicode/utf16"
)

var markdownNewlineCases = []struct{ marked, result string }{
	{"- хлеб|", "- хлеб\n- |"},
	{"* хлеб|\n* молоко", "* хлеб\n* |\n* молоко"},
	{"9. девять|", "9. девять\n10. |"},
	{"1) раз|", "1) раз\n2) |"},
	{"  - [x] сделано|", "  - [x] сделано\n  - [ ] |"},
	{"- хлеб |и молоко", "- хлеб \n- |и молоко"},
	{"- 😀 да|", "- 😀 да\n- |"},
	{"- хлеб\n- |", "- хлеб\n|"},
	{"- хлеб\n  - |", "- хлеб\n|"},
	{"- [ ] хлеб\n- [ ] |", "- [ ] хлеб\n|"},
	{"1. раз\n2. |\nдальше", "1. раз\n|\nдальше"},
	{"> цитата|", "> цитата\n> |"},
	{"> цитата\n> |", "> цитата\n|"},
	{"> цитата\n> ещё|", "> цитата\n> ещё\n> |"},
	{"> - пункт|", "> - пункт\n> - |"},
	{"> - пункт\n> - |", "> - пункт\n> |"},
	{"просто текст|", ""},
	{"# Заголовок|", ""},
	{"```\n- не список|\n```", ""},
	{"    - не список|", ""},
	{"- - -|", ""},
	{"-не список|", ""},
	{"|- хлеб", ""},
	{"-| хлеб", ""},
	{"заголовок\n- |", "заголовок\n|"},
}

type newlineInput struct {
	Text   string `json:"text"`
	Cursor uint32 `json:"cursor"`
}

func unmark(s string) newlineInput {
	before, after, _ := strings.Cut(s, "|")
	return newlineInput{before + after, uint32(len(utf16.Encode([]rune(before))))}
}

func TestMarkdownNewline(t *testing.T) {
	for _, tc := range markdownNewlineCases {
		in := unmark(tc.marked)
		got := MarkdownNewline(in.Text, in.Cursor)
		if tc.result == "" {
			if got != nil {
				t.Errorf("%q: unexpected edit %+v", tc.marked, got)
			}
			continue
		}
		if got == nil {
			t.Errorf("%q: missing edit", tc.marked)
			continue
		}
		units := utf16.Encode([]rune(in.Text))
		if got.Start > got.End || got.End > uint32(len(units)) {
			t.Fatalf("%q: invalid range %+v", tc.marked, got)
		}
		text := string(utf16.Decode(units[:got.Start])) + got.Text + string(utf16.Decode(units[got.End:]))
		if want := unmark(tc.result); text != want.Text || got.Cursor != want.Cursor {
			t.Errorf("%q: got %q at %d, want %q at %d", tc.marked, text, got.Cursor, want.Text, want.Cursor)
		}
	}
	for _, cursor := range []uint32{3, 99} {
		if got := MarkdownNewline("- 😀", cursor); got != nil {
			t.Errorf("invalid cursor %d: %+v", cursor, got)
		}
	}
}

func TestMarkdownNewlineMatchesRust(t *testing.T) {
	reader := os.Getenv("LISTS_RUST_MARKDOWN")
	if reader == "" {
		t.Skip("set LISTS_RUST_MARKDOWN to the Rust markdown_newline example")
	}
	var inputs []newlineInput
	for _, tc := range markdownNewlineCases {
		inputs = append(inputs, unmark(tc.marked))
	}
	inputs = append(inputs, newlineInput{"- 😀", 3}, newlineInput{"- 😀", 99}, unmark("> > 😀|"), unmark("\r\n- 😀|\r\n- b"), unmark("- \t- x|"))
	body, err := json.Marshal(inputs)
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.CommandContext(t.Context(), reader)
	cmd.Stdin = bytes.NewReader(body)
	out, err := cmd.Output()
	if err != nil {
		t.Fatal(err)
	}
	var reference []*MarkdownEdit
	if err := json.Unmarshal(out, &reference); err != nil || len(reference) != len(inputs) {
		t.Fatalf("invalid Rust reference: %s %v", out, err)
	}
	for i, in := range inputs {
		if got := MarkdownNewline(in.Text, in.Cursor); !reflect.DeepEqual(got, reference[i]) {
			t.Errorf("%q at %d: Go %+v, Rust %+v", in.Text, in.Cursor, got, reference[i])
		}
	}
	t.Logf("compared %d inputs with Rust", len(inputs))
}
