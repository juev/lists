package store

import (
	"context"
	"database/sql"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

// ImportCSV detects a supported CSV format before writing it as a single transaction.
func ImportCSV(ctx context.Context, db *sql.DB, name string, data []byte, now time.Time) (ImportReport, error) {
	if !utf8.Valid(data) {
		return ImportReport{}, errors.New("CSV import is not UTF-8")
	}
	source := strings.TrimLeft(string(data), "\ufeff")
	r := csv.NewReader(strings.NewReader(source))
	r.FieldsPerRecord = -1
	for range 16 {
		start := r.InputOffset()
		row, err := r.Read()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return ImportReport{}, err
		}
		columns := csvColumns(row, strings.TrimSpace)
		if columns["Folder Name"] != 0 && columns["List Name"] != 0 && columns["Title"] != 0 {
			doc, notes, err := tickTickImport(r, columns, len(row), now)
			if err != nil {
				return ImportReport{}, err
			}
			return writeImport(ctx, db, "TickTick", doc, notes, now)
		}
		if start == 0 && (columns["CONTENT"] != 0 || columns["Task ID"] != 0) {
			break
		}
	}
	r = csv.NewReader(strings.NewReader(source))
	r.FieldsPerRecord = -1
	header, err := r.Read()
	if err != nil {
		return ImportReport{}, err
	}
	if strings.HasPrefix(source, "\n") || strings.HasPrefix(source, "\r\n") {
		return ImportReport{}, errors.New("CSV import must start with the header")
	}
	if columns := csvColumns(header, strings.TrimSpace); columns["Task ID"] != 0 && columns["Type"] != 0 && columns["Name"] != 0 {
		doc, notes, err := omniFocusImport(r, columns, name, now)
		if err != nil {
			return ImportReport{}, err
		}
		return writeImport(ctx, db, "OmniFocus", doc, notes, now)
	}
	return importTodoist(ctx, db, name, source, r, header, now)
}

func csvColumns(header []string, normalize func(string) string) map[string]int {
	columns := map[string]int{}
	for i, col := range header {
		key := normalize(col)
		if columns[key] == 0 {
			columns[key] = i + 1
		}
	}
	return columns
}

func importTodoist(ctx context.Context, db *sql.DB, name, source string, r *csv.Reader, header []string, now time.Time) (ImportReport, error) {
	columns := csvColumns(header, func(s string) string { return strings.ToUpper(strings.TrimSpace(s)) })
	if columns["TYPE"] == 0 {
		return ImportReport{}, errors.New("not a Todoist CSV: no TYPE column")
	}
	if columns["CONTENT"] == 0 {
		return ImportReport{}, errors.New("not a Todoist CSV: no CONTENT column")
	}
	quote := importText
	doc := importDocument{Lists: []importRow{{"id": quote(name), "name": quote(name)}}}
	var parents []string
	var rowNumber, undated int
	today := civilDay(now)
	for {
		start := r.InputOffset()
		row, err := r.Read()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return ImportReport{}, err
		}
		consumed := source[start:r.InputOffset()]
		// encoding/csv skips blank rows; Rust counts them in the stable source ID and clears its stack.
		for strings.HasPrefix(consumed, "\n") || strings.HasPrefix(consumed, "\r\n") {
			_, consumed, _ = strings.Cut(consumed, "\n")
			rowNumber++
			parents = parents[:0]
		}
		rowNumber++
		// Preserve embedded CRLF that encoding/csv normalizes even inside quotes.
		var lines []string
		firstLine, _ := r.FieldPos(0)
		get := func(key string) string {
			if i := columns[key] - 1; i >= 0 && i < len(row) {
				value := row[i]
				if strings.Contains(value, "\n") {
					if lines == nil {
						lines = strings.Split(consumed, "\n")
					}
					line, _ := r.FieldPos(i)
					var original strings.Builder
					for index, part := range strings.Split(value, "\n") {
						if index != 0 {
							if strings.HasSuffix(lines[line-firstLine+index-1], "\r") {
								original.WriteByte('\r')
							}
							original.WriteByte('\n')
						}
						original.WriteString(part)
					}
					value = original.String()
				}
				return strings.TrimSpace(value)
			}
			return ""
		}
		switch strings.ToLower(get("TYPE")) {
		case "task":
			indent, err := strconv.ParseUint(get("INDENT"), 10, 64)
			if err != nil {
				indent = 1
			}
			parents = parents[:min(max(1, indent)-1, uint64(len(parents)))]
			key := fmt.Sprintf("%s#%d", name, rowNumber)
			task := importRow{"id": quote(key), "list": quote(name)}
			if len(parents) != 0 {
				task["parent"] = quote(parents[len(parents)-1])
			}
			parents = append(parents, key)
			var words, tags []string
			for _, word := range strings.Fields(get("CONTENT")) {
				if label, ok := strings.CutPrefix(word, "@"); ok && label != "" {
					tags = append(tags, label)
				} else {
					words = append(words, word)
				}
			}
			task["title"] = quote(strings.Join(words, " "))
			task["tags"], _ = json.Marshal(tags)
			if value := get("PRIORITY"); value == "1" || value == "2" || value == "3" {
				task["priority"] = quote(priorityName(int64('4' - value[0])))
			}
			notes := get("DESCRIPTION")
			if date := get("DATE"); date != "" {
				var due string
				if len(date) >= len(dateLayout) {
					if parsed, err := time.Parse(dateLayout, date[:len(dateLayout)]); err == nil {
						due = parsed.Format(dateLayout)
					}
				}
				if due == "" {
					due = parseQuickAdd(date, today).due
				}
				if due == "" || strings.Contains(strings.ToLower(date), "every") {
					undated++
					notes = strings.TrimSpace(notes + "\nTodoist date: " + date)
				}
				if due != "" {
					task["due"] = quote(due)
				}
			}
			task["notes"] = quote(notes)
			doc.Tasks = append(doc.Tasks, task)
		case "note":
			if len(doc.Tasks) != 0 {
				task := doc.Tasks[len(doc.Tasks)-1]
				task["notes"] = quote(strings.TrimSpace(task.string("notes") + "\n" + get("CONTENT")))
			}
		default:
			parents = parents[:0]
		}
	}
	var notes []string
	if undated > 0 {
		notes = append(notes, fmt.Sprintf("%d tasks had a date or a repeat written in words that was not understood; the original text was added to their notes.", undated))
	}
	notes = append(notes, "Sections, assignees and completed tasks are not part of a Todoist export.")
	return writeImport(ctx, db, "Todoist", doc, notes, now)
}
