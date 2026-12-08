package core

import (
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/extension"
	"github.com/yuin/goldmark/parser"
	"github.com/yuin/goldmark/text"
)

type MarkdownEdit struct {
	Start  uint32 `json:"start"`
	End    uint32 `json:"end"`
	Text   string `json:"text"`
	Cursor uint32 `json:"cursor"`
}

// MarkdownNewline returns the special Return edit, using UTF-16 offsets.
func MarkdownNewline(note string, cursor uint32) *MarkdownEdit {
	if !utf8.ValidString(note) {
		return nil
	}
	at := 0
	for remaining := cursor; remaining != 0; {
		if at == len(note) {
			return nil
		}
		r, n := utf8.DecodeRuneInString(note[at:])
		units := runeUnits(r)
		if units > remaining {
			return nil
		}
		remaining -= units
		at += n
	}
	start := strings.LastIndexByte(note[:at], '\n') + 1
	line, _, _ := strings.Cut(note[start:], "\n")
	lead, end, quoted, checkbox, marker := markdownPrefix(line)
	if (!quoted && marker == "") || at-start < end {
		return nil
	}
	check := &markerAtLine{start: start, end: start + max(end, 1)}
	ctx := parser.NewContext()
	ctx.Set(markerKey, check)
	newlineParser.Parse(text.NewReader([]byte(note)), parser.WithContext(ctx))
	if !check.found {
		return nil
	}
	if strings.TrimSpace(line[end:]) == "" {
		keep := 0
		if quoted && marker != "" {
			keep = lead
		}
		from := cursor - utf16Units(note[start+keep:at])
		return &MarkdownEdit{Start: from, End: from + utf16Units(line[keep:]), Cursor: from}
	}
	insert := "\n" + line[:lead] + marker
	if marker != "" {
		insert += " "
	}
	if checkbox {
		insert += "[ ] "
	}
	return &MarkdownEdit{Start: cursor, End: cursor, Text: insert, Cursor: cursor + utf16Units(insert)}
}

func runeUnits(r rune) uint32 {
	if r >= 0x10000 {
		return 2
	}
	return 1
}

func utf16Units(s string) uint32 {
	var n uint32
	for _, r := range s {
		n += runeUnits(r)
	}
	return n
}

func markdownPrefix(line string) (lead, end int, quoted, checkbox bool, marker string) {
	blank := func(i int) bool { return i < len(line) && (line[i] == ' ' || line[i] == '\t') }
	ends := func(i int) bool { return i == len(line) || blank(i) }
	i := 0
	for {
		for blank(i) {
			i++
		}
		if i == len(line) || line[i] != '>' {
			break
		}
		quoted = true
		i++
	}
	lead = i
	if i < len(line) && strings.ContainsRune("-*+", rune(line[i])) && ends(i+1) {
		marker = line[i : i+1]
		i++
	} else {
		j := i
		for j < len(line) && line[j] >= '0' && line[j] <= '9' {
			j++
		}
		if j > i && j-i <= 9 && j < len(line) && (line[j] == '.' || line[j] == ')') && ends(j+1) {
			n, _ := strconv.Atoi(line[i:j])
			marker = strconv.Itoa(n+1) + line[j:j+1]
			i = j + 1
		}
	}
	if marker != "" {
		if blank(i) {
			i++
		}
		if i+3 <= len(line) && line[i] == '[' && line[i+2] == ']' && strings.ContainsRune(" xX", rune(line[i+1])) && ends(i+3) {
			checkbox = true
			i += 3
			if blank(i) {
				i++
			}
		}
	}
	return lead, i, quoted, checkbox, marker
}

type markerAtLine struct {
	start, end int
	found      bool
}

var markerKey = parser.NewContextKey()

// The parser, not the prefix, decides whether the marker is real Markdown.
type observeMarker struct{ parser.BlockParser }

func (b observeMarker) Open(parent ast.Node, r text.Reader, ctx parser.Context) (ast.Node, parser.State) {
	_, pos := r.Position()
	line, _ := r.PeekLine()
	offset := max(ctx.BlockOffset(), 0)
	node, state := b.BlockParser.Open(parent, r, ctx)
	// Lists treats a single setext dash as an unfinished list item.
	if node != nil && (node.Kind() != ast.KindHeading || strings.TrimSpace(string(line)) == "-") {
		if check, ok := ctx.Get(markerKey).(*markerAtLine); ok {
			start := pos.Start + offset
			check.found = check.found || (start >= check.start && start < check.end)
		}
	}
	return node, state
}

func (b observeMarker) Continue(node ast.Node, r text.Reader, ctx parser.Context) parser.State {
	_, pos := r.Position()
	state := b.BlockParser.Continue(node, r, ctx)
	if node.Kind() == ast.KindBlockquote && state&parser.Continue != 0 {
		if check, ok := ctx.Get(markerKey).(*markerAtLine); ok {
			check.found = check.found || (pos.Start >= check.start && pos.Start < check.end)
		}
	}
	return state
}

var newlineParser = func() parser.Parser {
	const setextPriority = 100 // Goldmark's default Setext heading parser.
	blocks := parser.DefaultBlockParsers()
	for i, entry := range blocks {
		if entry.Priority == setextPriority || entry.Value == parser.NewListItemParser() || entry.Value == parser.NewBlockquoteParser() {
			blocks[i].Value = observeMarker{entry.Value.(parser.BlockParser)}
		}
	}
	p := parser.NewParser(parser.WithBlockParsers(blocks...),
		parser.WithInlineParsers(parser.DefaultInlineParsers()...),
		parser.WithParagraphTransformers(parser.DefaultParagraphTransformers()...))
	return goldmark.New(goldmark.WithParser(p), goldmark.WithExtensions(extension.Table, extension.TaskList)).Parser()
}()
