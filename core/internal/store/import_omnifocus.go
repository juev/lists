package store

import (
	"encoding/csv"
	"encoding/json"
	"fmt"
	"strings"
	"time"
)

func omniFocusImport(r *csv.Reader, columns map[string]int, name string, now time.Time) (importDocument, []string, error) {
	rows, err := r.ReadAll()
	if err != nil {
		return importDocument{}, nil, err
	}
	get := func(row []string, col string) string {
		if i := columns[col] - 1; i >= 0 && i < len(row) {
			return strings.TrimSpace(row[i])
		}
		return ""
	}
	const momentLayout = "2006-01-02T15:04"
	moment := func(raw string) json.RawMessage {
		for _, layout := range []string{"2006-01-02 15:04:05 -0700", "2006-01-02 15:04:05 -07:00"} {
			if parsed, err := time.Parse(layout, raw); err == nil {
				return importText(parsed.In(now.Location()).Format(momentLayout))
			}
		}
		return nil
	}
	ids := make(map[string]bool, len(rows))
	for _, row := range rows {
		ids[get(row, "Task ID")] = true
	}
	list := importText(name)
	doc := importDocument{Lists: []importRow{{"id": list, "name": list}}}
	tagColumn := "Tags"
	if columns[tagColumn] == 0 {
		tagColumn = "Context"
	}
	var durations, planned int
	for _, row := range rows {
		id := get(row, "Task ID")
		if id == "" {
			continue
		}
		task := importRow{"id": importText(id), "title": importText(get(row, "Name")), "notes": importText(get(row, "Notes")),
			"start": moment(get(row, "Start Date")), "due": moment(get(row, "Due Date"))}
		kind := get(row, "Type")
		if kind != "Inbox" {
			task["list"] = list
			for path := id; ; {
				dot := strings.LastIndexByte(path, '.')
				if dot < 0 {
					break
				}
				path = path[:dot]
				if ids[path] {
					task["parent"] = importText(path)
					break
				}
			}
		}
		if kind == "Project" {
			task["project"] = json.RawMessage("true")
		}
		status, completed := strings.ToLower(get(row, "Status")), get(row, "Completion Date")
		if completed != "" || status == "done" || status == "completed" || status == "dropped" {
			task["done"] = moment(completed)
			if task["done"] == nil {
				task["done"] = importText(now.Format(momentLayout))
			}
		}
		if status == "dropped" {
			task["wontDo"] = json.RawMessage("true")
		}
		if get(row, "Flagged") == "1" {
			task["priority"] = importText("high")
		}
		task["tags"], _ = json.Marshal(strings.Split(get(row, tagColumn), ","))
		if get(row, "Duration") != "" {
			durations++
		}
		if get(row, "Planned Date") != "" {
			planned++
		}
		doc.Tasks = append(doc.Tasks, task)
	}
	var notes []string
	for _, item := range []struct {
		count int
		text  string
	}{{durations, "an estimated duration"}, {planned, "a planned date"}} {
		if item.count > 0 {
			noun := "tasks"
			if item.count == 1 {
				noun = "task"
			}
			notes = append(notes, fmt.Sprintf("%d %s had %s, which is not imported.", item.count, noun, item.text))
		}
	}
	return doc, append(notes, "An OmniFocus export has no repeat rules, folders or attachments."), nil
}
