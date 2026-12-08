package core

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"reflect"
	"testing"
	"unicode/utf8"
)

func TestMarkdownInlineLayoutMatchesRust(t *testing.T) {
	checkMarkdownLayout(t, []string{"", "\n\n", "обычный текст", "😀 **да**", "***оба*** и ~~нет~~ и __так__ и _эдак_",
		"**не закрыто и `тоже", "2 * 3 * 4", "вызов `f(x)` и ``a`b``", "`**нет**`", "**один**\n\n*два*\nи ещё", "` a\n b `", "~single~ and ~~both~~"})
}

func TestMarkdownLinkLayoutMatchesRust(t *testing.T) {
	checkMarkdownLayout(t, []string{
		"[по сноске][1], <https://a.example/x> и голая https://b.example/y?z=1.\n\n[1]: https://c.example",
		"<me@example.org>", "[https://a.example](https://b.example)", "`https://a.example`", "xhttps://a.example",
		"Https://example.org/A и [x](HTTPS://EXAMPLE.ORG)", "[x](MailTo:me@example.org)", "Https://",
		"![схема](https://example.org/a.png)", "![](https://example.org/a.png)", "[x](javascript:alert(1))",
		"[x](/relative)", "<lists://add?title=x>", "текст <b>не жирный</b> дальше", "[**bold**](https://example.org)", "Ёж Https://a.example",
	})
}

func TestMarkdownBlockLayoutMatchesRust(t *testing.T) {
	checkMarkdownLayout(t, []string{
		"# План\n\n**важно** и *срочно*, см. [сайт](https://example.org)", "### Три ###", "Заголовок\n===\n\nВторой\n---",
		"текст\n-", "текст\n- ", "- хлеб\n  - ", "текст\n--",
		"```rust\nlet a = *b*;\n```\nпосле", "```\nкод", "абзац\n\n    отступ\n", "```\n```", "абзац\n\n---\n\nпосле",
		"- один\n- два\n  1. вложенный\n  2) другой\n* три\n+ четыре", "- пункт\n\n  второй абзац",
		"- [ ] хлеб\n- [x] молоко\n1. [X] нумерованный", "- \n- [ ] \n> \n1. ",
		"> первая\n> вторая\nленивая\n\n> > вложенная\n> > ещё", "- > в списке\n  > дальше",
		"| а | б |\n|---|---|\n| **1** | 2 |", "до\n\n| a |\n|-|\n", "<img src=x onerror=alert(1)>",
		"- пункт\n\n  | a | b |\n  |---|---|\n  | 1 |   |\n> | q | w |\n> |---|---|\n> | 1 | 2 |",
		"до\n\nимя | 😀 длинная ячейка | c\n:-- | :-: | --:\n**ж** | два |\nодна\n| a | b | c | лишняя |\n\nпосле",
		"# 😀\n- [ ] 👨‍👩‍👧 **семья**\n> цитата\r\nс CRLF\r\n\r\n```\nкод\n```\n",
	})
}

func TestMarkdownEscapeLayoutMatchesRust(t *testing.T) {
	checkMarkdownLayout(t, []string{`\*не курсив\*`, `- пункт \# и *так\**`, `# Заголовок \#`, `*\*вложенный*`,
		`ссылка [с\[кобкой](https://example.org)`, `\не экранировано и \\да`, "\tкод \\*", "```\n\\*\n```"})
}

func FuzzMarkdownLayoutRanges(f *testing.F) {
	for _, note := range []string{"😀 **да**", "```\n```", "- [ ]\n> > abc", "# \r\n\r\n| a |\n|-|", "[**a**](https://example.org)", "\t-\t\t> **\r\n"} {
		f.Add(note)
	}
	f.Fuzz(func(t *testing.T, note string) {
		if len(note) > 4096 || !utf8.ValidString(note) {
			return
		}
		boundaries := map[uint32]bool{0: true}
		var size uint32
		for _, r := range note {
			size += runeUnits(r)
			boundaries[size] = true
		}
		layout := LayoutMarkdown(note)
		var end uint32
		for _, b := range layout.Blocks {
			if b[0] < end || b[0] >= b[1] || !boundaries[b[0]] || !boundaries[b[1]] {
				t.Fatalf("invalid block %v for %q", b, note)
			}
			end = b[1]
		}
		for _, s := range layout.Spans {
			if s.Start >= s.End || !boundaries[s.Start] || !boundaries[s.End] || int(s.Block) >= len(layout.Blocks) {
				t.Fatalf("invalid span %+v for %q", s, note)
			}
			b := layout.Blocks[s.Block]
			if s.Start < b[0] || s.Start >= b[1] {
				t.Fatalf("span %+v does not start in block %v for %q", s, b, note)
			}
		}
		for _, table := range layout.Tables {
			if table.Start >= table.End || !boundaries[table.Start] || !boundaries[table.End] || int(table.Block) >= len(layout.Blocks) {
				t.Fatalf("invalid table range %+v for %q", table, note)
			}
			for _, row := range table.Rows {
				for _, cell := range row.Cells {
					if cell[0] > cell[1] || cell[0] < table.Start || cell[1] > table.End || !boundaries[cell[0]] || !boundaries[cell[1]] {
						t.Fatalf("invalid table cell %v for %q", cell, note)
					}
				}
			}
		}
	})
}

func checkMarkdownLayout(t *testing.T, cases []string) {
	t.Helper()
	oracle := os.Getenv("LISTS_RUST_MARKDOWN")
	if oracle == "" {
		t.Skip("set LISTS_RUST_MARKDOWN to the Rust example")
	}

	input, err := json.Marshal(cases)
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.CommandContext(t.Context(), oracle, "layout")
	cmd.Stdin = bytes.NewReader(input)
	output, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("Rust layout: %v %s", err, output)
	}
	var want []MarkdownLayout
	if err := json.Unmarshal(output, &want); err != nil || len(want) != len(cases) {
		t.Fatalf("Rust response: %v %s", err, output)
	}
	for i, note := range cases {
		t.Run(note, func(t *testing.T) {
			if got := LayoutMarkdown(note); !reflect.DeepEqual(want[i], got) {
				a, _ := json.Marshal(want[i])
				b, _ := json.Marshal(got)
				t.Fatalf("Rust %s\nGo   %s", a, b)
			}
		})
	}
}
