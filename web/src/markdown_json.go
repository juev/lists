package main

func webMarkdown(notes string) ([][4]any, []MarkdownTable) {
	layout := LayoutMarkdown(notes)
	spans := make([][4]any, 0, len(layout.Spans))
	tables := make([]MarkdownTable, 0, len(layout.Tables))
	for _, span := range layout.Spans {
		kind := span.Kind
		var detail any
		switch kind {
		case "heading":
			detail = span.Level
		case "link":
			detail = span.URL
		case "checkbox":
			detail = span.Checked
		case "list_marker":
			kind, detail = "marker", span.Ordered
		case "quote_marker":
			kind = "quoteMarker"
		case "table_row":
			kind = "tableRow"
		case "code_block":
			kind = "codeBlock"
		}
		spans = append(spans, [4]any{span.Start, span.End, kind, detail})
	}
	for _, table := range layout.Tables {
		tables = append(tables, table.MarkdownTable)
	}
	return spans, tables
}
