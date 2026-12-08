package core

import (
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/yuin/goldmark/ast"
	tableast "github.com/yuin/goldmark/extension/ast"
	"github.com/yuin/goldmark/text"
)

type MarkdownTable struct {
	Start   uint32             `json:"start"`
	End     uint32             `json:"end"`
	Columns []string           `json:"columns"`
	Rows    []MarkdownTableRow `json:"rows"`
}

type MarkdownTableRow struct {
	Header bool        `json:"header"`
	Cells  [][2]uint32 `json:"cells"`
}

// MarkdownTables returns table bounds and cells in the browser's UTF-16 format.
func MarkdownTables(note string) []MarkdownTable {
	if !utf8.ValidString(note) {
		return []MarkdownTable{}
	}
	return markdownTables(note, newlineParser.Parse(text.NewReader([]byte(note))), markdownOffsets(note))
}

func markdownTables(note string, root ast.Node, units []uint32) []MarkdownTable {
	tables := []MarkdownTable{}
	lineEnd := func(start int) int {
		line, _, _ := strings.Cut(note[start:], "\n")
		return start + len(strings.TrimRight(line, " \t\r"))
	}

	_ = ast.Walk(root, func(n ast.Node, entering bool) (ast.WalkStatus, error) {
		table, ok := n.(*tableast.Table)
		if !entering || !ok {
			return ast.WalkContinue, nil
		}
		start := table.FirstChild().Pos()
		result := MarkdownTable{Start: units[start]}
		for _, align := range table.Alignments {
			name := ""
			if align != tableast.AlignNone {
				name = align.String()
			}
			result.Columns = append(result.Columns, name)
		}
		for row := table.FirstChild(); row != nil; row = row.NextSibling() {
			end := lineEnd(row.Pos())
			result.End = units[end]
			entry := MarkdownTableRow{Header: row.Kind() == tableast.KindTableHeader}
			for cell := row.FirstChild(); cell != nil; cell = cell.NextSibling() {
				a, b := end, end
				if cell.Lines().Len() != 0 {
					seg := cell.Lines().At(0)
					value := note[seg.Start:seg.Stop]
					trimmed := strings.TrimSpace(value)
					a = min(end, seg.Stop-len(strings.TrimLeftFunc(value, unicode.IsSpace)))
					b = min(end, a+len(trimmed))
				}
				entry.Cells = append(entry.Cells, [2]uint32{units[a], units[b]})
			}
			result.Rows = append(result.Rows, entry)
		}
		if len(result.Rows) == 1 {
			if i := strings.IndexByte(note[start:], '\n'); i >= 0 {
				result.End = units[lineEnd(start+i+1)]
			}
		}
		tables = append(tables, result)
		return ast.WalkSkipChildren, nil
	})
	return tables
}
