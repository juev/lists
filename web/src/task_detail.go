package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"os"

	"github.com/juev/lists/core"
)

func serveTaskDetail(w http.ResponseWriter, r *http.Request, db *sql.DB, root *os.Root) {
	id := r.URL.Query().Get("id")
	detail, err := core.ReadTaskDetail(r.Context(), db, root, id)
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	encoder := json.NewEncoder(w)
	if err != nil {
		status, message := http.StatusInternalServerError, "could not read task"
		if errors.Is(err, sql.ErrNoRows) {
			status, message = http.StatusNotFound, "not found: task "+id
		}
		w.WriteHeader(status)
		_ = encoder.Encode(map[string]string{"error": message})
		return
	}
	layout := core.LayoutMarkdown(detail.Task.Notes)
	spans := make([][4]any, 0, len(layout.Spans))
	for _, s := range layout.Spans {
		kind := s.Kind
		var value any
		switch kind {
		case "heading":
			value = s.Level
		case "link":
			value = s.URL
		case "checkbox":
			value = s.Checked
		case "list_marker":
			kind, value = "marker", s.Ordered
		case "strikethrough":
			kind = "strike"
		case "code_block":
			kind = "codeBlock"
		case "quote_marker":
			kind = "quoteMarker"
		case "table_row":
			kind = "tableRow"
		}
		spans = append(spans, [4]any{s.Start, s.End, kind, value})
	}
	tables := make([]core.MarkdownTable, 0, len(layout.Tables))
	for _, table := range layout.Tables {
		tables = append(tables, table.MarkdownTable)
	}
	attachments := make([]map[string]any, 0, len(detail.Attachments))
	for _, a := range detail.Attachments {
		attachments = append(attachments, map[string]any{"id": a.ID, "name": a.Name, "mime": a.MIME, "size": a.Size, "present": a.Present, "preview": attachmentPreview(a.MIME)})
	}
	_ = encoder.Encode(map[string]any{"task": detail.Task, "subtasks": detail.Subtasks, "attachments": attachments, "markdown": spans, "tables": tables})
}

func attachmentPreview(mime string) any {
	switch mime {
	case "image/png", "image/jpeg", "image/gif", "image/webp":
		return "image"
	case "application/pdf":
		return "pdf"
	default:
		return nil
	}
}
