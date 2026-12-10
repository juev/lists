package main

import (
	"slices"
	"sort"
	"strings"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/extension"
	tableast "github.com/yuin/goldmark/extension/ast"
	"github.com/yuin/goldmark/parser"
	"github.com/yuin/goldmark/text"
	"github.com/yuin/goldmark/util"
)

type MarkdownLayout struct {
	Spans  []MarkdownSpan        `json:"spans"`
	Blocks [][2]uint32           `json:"blocks"`
	Tables []MarkdownLayoutTable `json:"tables"`
}

type MarkdownLayoutTable struct {
	MarkdownTable
	Block uint32 `json:"block"`
}

type MarkdownSpan struct {
	Kind    string `json:"kind"`
	Start   uint32 `json:"start"`
	End     uint32 `json:"end"`
	Block   uint32 `json:"block"`
	Level   int    `json:"level,omitempty"`
	URL     string `json:"url,omitempty"`
	Ordered *bool  `json:"ordered,omitempty"`
	Checked *bool  `json:"checked,omitempty"`
}

type markdownBytes struct{ start, end int }

type sourceSpan struct {
	markdownBytes
	style MarkdownSpan
}

var inlineRangesKey = parser.NewContextKey()

type observeInlineRange struct{ parser.InlineParser }

type observeBlockRange struct{ parser.BlockParser }

func (p observeBlockRange) Open(parent ast.Node, r text.Reader, ctx parser.Context) (ast.Node, parser.State) {
	line, pos := r.PeekLine()
	n, state := p.BlockParser.Open(parent, r, ctx)
	if n != nil && len(line) != 0 {
		start := min(pos.Stop, pos.Start+max(ctx.BlockOffset()-pos.Padding, 0))
		ctx.Get(inlineRangesKey).(map[ast.Node]markdownBytes)[n] = markdownBytes{start, pos.Stop}
	}
	return n, state
}

func (p observeBlockRange) Continue(n ast.Node, r text.Reader, ctx parser.Context) parser.State {
	line, pos := r.PeekLine()
	state := p.BlockParser.Continue(n, r, ctx)
	_, after := r.Position()
	if len(line) != 0 && (state&parser.Continue != 0 || after.Start > pos.Start) {
		ranges := ctx.Get(inlineRangesKey).(map[ast.Node]markdownBytes)
		if span, ok := ranges[n]; ok {
			span.end = max(span.end, pos.Stop)
			ranges[n] = span
		}
	}
	return state
}

func (p observeInlineRange) Parse(parent ast.Node, r text.Reader, ctx parser.Context) ast.Node {
	_, start := r.Position()
	n := p.InlineParser.Parse(parent, r, ctx)
	if n != nil {
		_, end := r.Position()
		ctx.Get(inlineRangesKey).(map[ast.Node]markdownBytes)[n] = markdownBytes{start.Start, end.Start}
	}
	return n
}

func (p observeInlineRange) CloseBlock(parent ast.Node, r text.Reader, ctx parser.Context) {
	if closer, ok := p.InlineParser.(parser.CloseBlocker); ok {
		closer.CloseBlock(parent, r, ctx)
	}
}

var layoutParser = func() parser.Parser {
	inlines := parser.DefaultInlineParsers()
	for i, p := range inlines {
		if p.Value == parser.NewCodeSpanParser() || p.Value == parser.NewLinkParser() || p.Value == parser.NewAutoLinkParser() || p.Value == parser.NewRawHTMLParser() {
			inlines[i].Value = observeInlineRange{p.Value.(parser.InlineParser)}
		}
	}
	inlines = append(inlines, util.Prioritized(observeInlineRange{extension.NewTaskCheckBoxParser()}, 0))
	blocks := parser.DefaultBlockParsers()
	for i, entry := range blocks {
		blocks[i].Value = observeBlockRange{entry.Value.(parser.BlockParser)}
	}
	p := parser.NewParser(parser.WithBlockParsers(blocks...), parser.WithInlineParsers(inlines...),
		parser.WithParagraphTransformers(parser.DefaultParagraphTransformers()...))
	return goldmark.New(goldmark.WithParser(p), goldmark.WithExtensions(extension.Table, extension.Strikethrough)).Parser()
}()

// LayoutMarkdown locates styling, editing blocks and table cells in UTF-16 units.
func LayoutMarkdown(note string) MarkdownLayout {
	result := MarkdownLayout{Spans: []MarkdownSpan{}, Blocks: [][2]uint32{}, Tables: []MarkdownLayoutTable{}}
	if !utf8.ValidString(note) {
		return result
	}
	positions := make(map[ast.Node]markdownBytes)
	ctx := parser.NewContext()
	ctx.Set(inlineRangesKey, positions)
	source := []byte(note)
	root := layoutParser.Parse(text.NewReader(source), parser.WithContext(ctx))
	var spans []sourceSpan
	var blocks []markdownBytes
	escapedLeading := make(map[ast.Node]bool)
	styled := func(start, end int, style MarkdownSpan) {
		if 0 <= start && start < end && end <= len(note) {
			spans = append(spans, sourceSpan{markdownBytes{start, end}, style})
		}
	}
	add := func(start, end int, kind string) { styled(start, end, MarkdownSpan{Kind: kind}) }
	line := func(at int) markdownBytes {
		at = min(len(note), max(at, 0))
		start := strings.LastIndexByte(note[:at], '\n') + 1
		end := len(note)
		if i := strings.IndexByte(note[at:], '\n'); i >= 0 {
			end = at + i
		}
		return markdownBytes{start, end}
	}
	trim := func(pos markdownBytes) markdownBytes {
		pos.start = min(len(note), max(pos.start, 0))
		pos.end = min(len(note), max(pos.start, pos.end))
		pos.end = pos.start + len(strings.TrimRight(note[pos.start:pos.end], "\n\r 	"))
		return pos
	}
	blockOf := func(pos markdownBytes) {
		pos = trim(pos)
		if pos.start < pos.end {
			blocks = append(blocks, markdownBytes{line(pos.start).start, pos.end})
		}
	}
	link := func(pos, inside markdownBytes, address string) {
		if url := markdownLinkAddress(address); url != "" {
			rangeOfLink := inside
			if inside.start == inside.end {
				rangeOfLink = pos
			}
			if rangeOfLink.start < rangeOfLink.end {
				spans = append(spans, sourceSpan{rangeOfLink, MarkdownSpan{Kind: "link", URL: url}})
			}
		}
		if inside.start < inside.end {
			add(pos.start, inside.start, "markup")
			add(inside.end, pos.end, "markup")
		}
	}
	_ = ast.Walk(root, func(n ast.Node, entering bool) (ast.WalkStatus, error) {
		if entering {
			return ast.WalkContinue, nil
		}
		var first, last, leadingEscape int
		for c := n.FirstChild(); c != nil; c = c.NextSibling() {
			if pos, ok := positions[c]; ok {
				if last == 0 {
					first = pos.start
					if escapedLeading[c] {
						leadingEscape = 1
					}
				}
				last = pos.end
			}
		}
		switch v := n.(type) {
		case *ast.Paragraph, *ast.TextBlock:
			if n.Lines().Len() != 0 {
				pos := markdownBytes{n.Lines().At(0).Start, n.Lines().At(n.Lines().Len() - 1).Stop}
				positions[n] = pos
				blockOf(pos)
			}
		case *ast.Heading:
			pos := positions[n]
			pos.start = min(pos.start, n.Pos())
			pos = trim(pos)
			positions[n] = pos
			blockOf(pos)
			if last > 0 && last < pos.end && strings.TrimSpace(note[last:pos.end]) == "-" {
				at := last + strings.IndexByte(note[last:pos.end], '-')
				ordered := false
				styled(at, at+1, MarkdownSpan{Kind: "list_marker", Ordered: &ordered})
				break
			}
			styled(pos.start, pos.end, MarkdownSpan{Kind: "heading", Level: v.Level})
			if last == 0 {
				add(pos.start, pos.end, "markup")
			} else {
				add(pos.start, first+leadingEscape, "markup")
				gap := note[min(last, pos.end):pos.end]
				gap = strings.TrimLeft(gap, "\r\n")
				if strings.TrimSpace(gap) != "" {
					add(pos.end-len(gap), pos.end, "markup")
				}
			}
		case *ast.CodeBlock, *ast.FencedCodeBlock:
			pos := positions[n]
			if n.Kind() == ast.KindCodeBlock && n.Lines().Len() != 0 {
				pos.start = n.Lines().At(0).Start
			}
			pos = trim(pos)
			positions[n] = pos
			blockOf(pos)
			add(pos.start, pos.end, "code_block")
			if n.Kind() == ast.KindFencedCodeBlock {
				firstEnd := min(line(pos.start).end, pos.end)
				add(pos.start, firstEnd, "markup")
				if firstEnd < pos.end {
					lastStart := line(pos.end).start
					fence := strings.TrimSpace(strings.TrimLeft(note[lastStart:pos.end], " >"))
					if len(fence) >= 3 && (strings.Trim(fence, "`") == "" || strings.Trim(fence, "~") == "") {
						add(lastStart, pos.end, "markup")
					}
				}
			}
		case *ast.ThematicBreak:
			pos := trim(positions[n])
			blockOf(pos)
			add(pos.start, pos.end, "rule")
		case *ast.HTMLBlock:
			blockOf(positions[n])
		case *ast.Blockquote:
			pos := positions[n]
			pos.end = max(pos.end, last)
			pos = trim(pos)
			positions[n] = pos
			add(pos.start, pos.end, "quote")
			depth := 0
			for p := n.Parent(); p != nil; p = p.Parent() {
				if p.Kind() == ast.KindBlockquote {
					depth++
				}
			}
			for at := pos.start; at < pos.end; {
				end := min(line(at).end, pos.end)
				i, outer := at, depth
				if at == pos.start {
					outer = 0
				}
				for {
					i += len(note[i:end]) - len(strings.TrimLeft(note[i:end], " 	"))
					if i == end || note[i] != '>' {
						break
					}
					i++
					if outer == 0 {
						j := i
						if j < end && note[j] == ' ' {
							j++
						}
						add(i-1, j, "quote_marker")
						break
					}
					outer--
				}
				at = end + 1
			}
		case *ast.ListItem:
			pos := positions[n]
			positions[n] = markdownBytes{pos.start, max(pos.end, last)}
			end := pos.start
			for end < len(note) && note[end] >= '0' && note[end] <= '9' {
				end++
			}
			if end < len(note) && strings.ContainsRune(".-+*)", rune(note[end])) {
				ordered := end != pos.start
				end++
				if firstChild := n.FirstChild(); firstChild != nil && firstChild.FirstChild() != nil && firstChild.FirstChild().Kind() == tableast.KindTaskCheckBox {
					if end < len(note) && note[end] == ' ' {
						end++
					}
					add(pos.start, end, "markup")
				} else {
					styled(pos.start, end, MarkdownSpan{Kind: "list_marker", Ordered: &ordered})
				}
			}
		case *ast.List:
			if last > first {
				positions[n] = markdownBytes{first, last}
			}
		case *tableast.TaskCheckBox:
			pos := positions[n]
			styled(pos.start, pos.start+3, MarkdownSpan{Kind: "checkbox", Checked: &v.IsChecked})
		case *tableast.Table:
			start := n.FirstChild().Pos()
			end := line(n.LastChild().Pos()).end
			if n.ChildCount() == 1 && end < len(note) {
				end = line(end + 1).end
			}
			pos := trim(markdownBytes{start, end})
			positions[n] = pos
			blockOf(pos)
			for at := start; at < pos.end; {
				end := min(line(at).end, pos.end)
				add(at, end, "table_row")
				at = end + 1
			}
		case *ast.Text:
			pos := markdownBytes{v.Segment.Start, v.Segment.Stop}
			positions[n] = pos
			if !v.IsRaw() {
				for i := pos.start; i+1 < pos.end; i++ {
					if note[i] != '\\' || !markdownASCIIPunctuation(note[i+1]) {
						continue
					}
					combined := false
					if i == pos.start && n.PreviousSibling() == nil {
						switch n.Parent().Kind() {
						case ast.KindHeading, ast.KindEmphasis, tableast.KindStrikethrough, ast.KindLink, ast.KindImage:
							combined = true
							escapedLeading[n] = true
						}
					}
					if !combined {
						add(i, i+1, "markup")
					}
					i++
				}
			}
			plain := true
			for p := n.Parent(); p != nil && p.Type() == ast.TypeInline; p = p.Parent() {
				switch p.Kind() {
				case ast.KindLink, ast.KindImage, ast.KindCodeSpan:
					plain = false
				}
			}
			if plain {
				spans = appendBareMarkdownLinks(spans, note, positions[n])
			}
		case *ast.Link:
			pos := positions[n]
			pos.start = n.Pos()
			positions[n] = pos
			link(pos, markdownBytes{first + leadingEscape, last}, string(v.Destination))
		case *ast.Image:
			pos := positions[n]
			pos.start = n.Pos()
			positions[n] = pos
			link(pos, markdownBytes{first + leadingEscape, last}, string(v.Destination))
		case *ast.AutoLink:
			pos := positions[n]
			if pos.start+1 < pos.end-1 {
				url := string(v.URL(source))
				if v.AutoLinkType == ast.AutoLinkEmail {
					url = "mailto:" + url
				}
				link(pos, markdownBytes{pos.start + 1, pos.end - 1}, url)
			}
		case *ast.CodeSpan:
			pos := positions[n]
			width := 0
			for i := pos.start; i < pos.end && note[i] == '`'; i++ {
				width++
			}
			add(pos.start, pos.start+width, "markup")
			add(pos.start+width, pos.end-width, "code")
			add(pos.end-width, pos.end, "markup")
		case *ast.Emphasis, *tableast.Strikethrough:
			kind, width := "strikethrough", 1
			if emphasis, ok := v.(*ast.Emphasis); ok {
				kind, width = "emphasis", emphasis.Level
				if width == 2 {
					kind = "strong"
				}
			} else if first > 1 && last+1 < len(note) && note[first-2:first] == "~~" && note[last:last+2] == "~~" {
				width = 2
			}
			if first >= width && last > first && last+width <= len(note) {
				add(first-width, first+leadingEscape, "markup")
				add(first+leadingEscape, last, kind)
				add(last, last+width, "markup")
				positions[n] = markdownBytes{first - width, last + width}
			}
		}
		return ast.WalkContinue, nil
	})
	units := markdownOffsets(note)
	slices.SortStableFunc(spans, func(a, b sourceSpan) int {
		if a.start != b.start {
			return a.start - b.start
		}
		return b.end - a.end
	})
	byRange := func(a, b markdownBytes) int {
		if a.start != b.start {
			return a.start - b.start
		}
		return a.end - b.end
	}
	slices.SortFunc(blocks, byRange)
	var fallbacks []markdownBytes
	var next, coveredUntil int
	for _, span := range spans {
		for next < len(blocks) && blocks[next].start <= span.start {
			coveredUntil = max(coveredUntil, blocks[next].end)
			next++
		}
		if span.start >= coveredUntil {
			block := line(span.start)
			fallbacks = append(fallbacks, block)
			coveredUntil = block.end
		}
	}
	blocks = append(blocks, fallbacks...)
	slices.SortFunc(blocks, byRange)
	end := 0
	for _, block := range blocks {
		start := max(end, block.start)
		if start < block.end {
			result.Blocks = append(result.Blocks, [2]uint32{units[start], units[block.end]})
			end = block.end
		}
	}
	blockAt := func(start uint32) int {
		i := sort.Search(len(result.Blocks), func(i int) bool { return result.Blocks[i][1] > start })
		if i < len(result.Blocks) && result.Blocks[i][0] <= start {
			return i
		}
		return -1
	}
	for _, span := range spans {
		start := units[span.start]
		if i := blockAt(start); i >= 0 {
			s := span.style
			s.Start, s.End, s.Block = start, units[span.end], uint32(i)
			result.Spans = append(result.Spans, s)
		}
	}
	for _, table := range markdownTables(note, root, units) {
		if i := blockAt(table.Start); i >= 0 {
			result.Tables = append(result.Tables, MarkdownLayoutTable{MarkdownTable: table, Block: uint32(i)})
		}
	}
	return result
}

func markdownASCIIPunctuation(c byte) bool {
	return c >= '!' && c <= '/' || c >= ':' && c <= '@' || c >= '[' && c <= '`' || c >= '{' && c <= '~'
}

func lowerMarkdownASCII(s string) string {
	return strings.Map(func(r rune) rune {
		if r >= 'A' && r <= 'Z' {
			return r + 'a' - 'A'
		}
		return r
	}, s)
}

func markdownLinkAddress(url string) string {
	for _, scheme := range []string{"https://", "http://", "mailto:"} {
		if len(url) >= len(scheme) && lowerMarkdownASCII(url[:len(scheme)]) == scheme {
			return scheme + url[len(scheme):]
		}
	}
	return ""
}

func appendBareMarkdownLinks(spans []sourceSpan, note string, pos markdownBytes) []sourceSpan {
	s := note[pos.start:pos.end]
	if !strings.Contains(s, "://") {
		return spans
	}
	lower := lowerMarkdownASCII(s)
	for from := 0; from < len(lower); {
		i := strings.Index(lower[from:], "http")
		if i < 0 {
			break
		}
		start := from + i
		if !strings.HasPrefix(lower[start:], "https://") && !strings.HasPrefix(lower[start:], "http://") {
			from = start + 4
			continue
		}
		prev, _ := utf8.DecodeLastRuneInString(s[:start])
		end := len(s)
		if i := strings.IndexFunc(s[start:], unicode.IsSpace); i >= 0 {
			end = start + i
		}
		end = start + len(strings.TrimRight(s[start:end], ".,;:!?)\"'>"))
		if url := markdownLinkAddress(s[start:end]); url != "" && !unicode.IsLetter(prev) && !unicode.IsNumber(prev) {
			if _, tail, _ := strings.Cut(url, "://"); tail != "" {
				spans = append(spans, sourceSpan{markdownBytes{pos.start + start, pos.start + end}, MarkdownSpan{Kind: "link", URL: url}})
			}
		}
		from = max(end, start+1)
	}
	return spans
}

func markdownOffsets(note string) []uint32 {
	units := make([]uint32, len(note)+1)
	var offset uint32
	for i, r := range note {
		units[i] = offset
		offset += uint32(utf16.RuneLen(r))
	}
	units[len(note)] = offset
	return units
}
