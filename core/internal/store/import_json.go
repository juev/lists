package store

import (
	"context"
	"crypto/sha1"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/juev/lists/core/internal/ordering"
)

type ImportReport struct {
	Source                    string
	Lists, Tasks, Attachments int
	Notes                     []string
}

type importRow map[string]json.RawMessage

func (r importRow) text(name string) *string {
	var value *string
	_ = json.Unmarshal(r[name], &value)
	return value
}

func (r importRow) string(name string) string {
	if v := r.text(name); v != nil {
		return *v
	}
	return ""
}

func (r importRow) flag(name string) *bool {
	var value *bool
	_ = json.Unmarshal(r[name], &value)
	return value
}

func (r importRow) array(name string) []json.RawMessage {
	var values []json.RawMessage
	_ = json.Unmarshal(r[name], &values)
	return values
}

type importDocument struct {
	Lists, Tasks, Filters []importRow
	files                 map[string][]import2DoFile
	blobs                 *os.Root
}

func importText(s string) json.RawMessage {
	data, _ := json.Marshal(s)
	return data
}

// ImportJSON adds or updates entities from Lists, Trello or Microsoft To Do.
func ImportJSON(ctx context.Context, db *sql.DB, data []byte, now time.Time) (ImportReport, error) {
	if !utf8.Valid(data) {
		return ImportReport{}, errors.New("JSON import is not UTF-8")
	}
	data = []byte(strings.TrimSpace(strings.TrimLeft(string(data), "\ufeff")))
	if len(data) != 0 && data[0] == '[' {
		return importMicrosoftToDo(ctx, db, data, now)
	}
	var root importRow
	if err := json.Unmarshal(data, &root); err != nil {
		return ImportReport{}, err
	}
	if root.string("format") != "lists" {
		if root["cards"] == nil || root["lists"] == nil {
			return importMicrosoftToDo(ctx, db, root["value"], now)
		}
		doc, notes, err := trelloImport(root, now)
		if err != nil {
			return ImportReport{}, err
		}
		return writeImport(ctx, db, "Trello", doc, notes, now)
	}
	var version uint64
	if err := json.Unmarshal(root["version"], &version); err != nil || version != 1 {
		return ImportReport{}, errors.New("unsupported Lists export version")
	}
	var doc importDocument
	if err := json.Unmarshal(data, &doc); err != nil {
		return ImportReport{}, err
	}
	return writeImport(ctx, db, "Lists", doc, nil, now)
}

func writeImport(ctx context.Context, db *sql.DB, source string, doc importDocument, notes []string, now time.Time) (ImportReport, error) {
	report := ImportReport{Source: source, Notes: notes}
	lists, tasks := map[string]string{}, map[string]string{}
	for _, list := range doc.Lists {
		if key := list.text("id"); key != nil && (source != "Lists" || *key != "inbox") {
			lists[*key] = importID(source, "list", *key)
		}
	}
	for _, task := range doc.Tasks {
		if key := task.text("id"); key != nil {
			tasks[*key] = importID(source, "task", *key)
		}
	}
	var files, longTags, filters int
	err := writeTransaction(ctx, db, func(tx *sql.Tx) error {
		clock, err := loadWriteClock(ctx, tx)
		if err != nil {
			return err
		}
		write := func(kind, id string, fields []taskField) error {
			if err := writeFields(ctx, tx, clock, now, kind, id, fields); err != nil {
				return err
			}
			return materializeEntity(ctx, tx, kind, id)
		}
		exists := func(kind, id string) (bool, error) {
			var found bool
			err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM fields WHERE kind=? AND id=?)`, kind, id).Scan(&found)
			return found, err
		}
		fallback, err := importDefaultList(ctx, tx)
		if err != nil {
			return err
		}
		var last sql.NullString
		if err := tx.QueryRowContext(ctx, `SELECT max(pos) FROM lists WHERE id<>'inbox'`).Scan(&last); err != nil {
			return err
		}
		for _, list := range doc.Lists {
			key := list.text("id")
			if key == nil || lists[*key] == "" {
				continue
			}
			id := lists[*key]
			name := strings.TrimSpace(list.string("name"))
			if name == "" {
				name = "Imported"
			}
			fields := []taskField{{"name", name}}
			if color := list.string("color"); color != "" {
				fields = append(fields, taskField{"color", strings.ToUpper(color)})
			}
			if icon := list.string("icon"); icon != "" {
				fields = append(fields, taskField{"icon", icon})
			}
			if sort := list.text("sort"); sort != nil {
				switch *sort {
				case "due", "priority", "title", "start":
				default:
					*sort = "manual"
				}
				fields = append(fields, taskField{"sort", *sort})
			}
			for _, pair := range [][2]string{{"show_done", "showDone"}, {"default_due", "defaultDueToday"}, {"archived", "archived"}} {
				if v := list.flag(pair[1]); v != nil {
					fields = append(fields, taskField{pair[0], *v})
				}
			}
			if p := list.text("defaultPriority"); p != nil {
				fields = append(fields, taskField{"default_priority", priorityValue(*p)})
			}
			if found, err := exists("list", id); err != nil {
				return err
			} else if !found {
				last.String = ordering.Between(last.String, "")
				fields = append(fields, taskField{"pos", last.String}, taskField{"deleted", false})
			}
			if err := write("list", id, fields); err != nil {
				return err
			}
			report.Lists++
		}
		cursor := map[string]string{}
		for _, task := range doc.Tasks {
			key := task.text("id")
			if key == nil {
				continue
			}
			files += len(task.array("attachments"))
			title := strings.TrimSpace(task.string("title"))
			if title == "" {
				continue
			}
			id := tasks[*key]
			list := fallback
			if key := task.text("list"); key != nil && lists[*key] != "" {
				list = lists[*key]
			}
			var parent *string
			container := "list:" + list
			if key := task.text("parent"); key != nil {
				if p := tasks[*key]; p != "" && p != id {
					parent = &p
					container = p
				}
			}
			pos := ordering.Between(cursor[container], "")
			cursor[container] = pos
			done := task.text("done")
			var wont *string
			if flag := task.flag("wontDo"); flag != nil && *flag {
				wont = done
			}
			var rule *repeat
			if json.Unmarshal(task["repeat"], &rule) != nil || (rule != nil && !validImportRepeat(rule)) {
				rule = nil
			}
			project := task.flag("project")
			fields := []taskField{{"title", title}, {"list", list}, {"parent", parent}, {"pos", pos},
				{"notes", strings.TrimSpace(task.string("notes"))}, {"start", task.text("start")}, {"due", task.text("due")},
				{"remind", task.text("remind")}, {"priority", priorityValue(task.string("priority"))}, {"done", done}, {"wont", wont},
				{"project", project != nil && *project && parent == nil}, {"repeat", rule}, {"deleted", false}}
			for _, value := range task.array("tags") {
				var raw string
				if json.Unmarshal(value, &raw) != nil {
					continue
				}
				name := strings.Join(strings.Fields(strings.ToLower(strings.TrimLeft(strings.TrimSpace(raw), "#"))), "-")
				if len(name) > 196 {
					longTags++
				} else if name != "" {
					fields = append(fields, taskField{"tag:" + name, true})
				}
			}
			if err := write("task", id, fields); err != nil {
				return err
			}
			for i, file := range doc.files[*key] {
				size, digest, err := import2DoBlob(doc.blobs, file, now)
				if err != nil {
					return err
				}
				attachment := importID(source, "attachment", fmt.Sprintf("%s#%d", *key, i))
				fields := []taskField{{"task", id}, {"name", file.name}, {"mime", attachmentMIME(file.name)}, {"size", size}, {"sha256", digest}, {"deleted", false}}
				if err := write("attachment", attachment, fields); err != nil {
					return err
				}
				report.Attachments++
			}
			report.Tasks++
		}
		if err := tx.QueryRowContext(ctx, `SELECT max(pos) FROM filters`).Scan(&last); err != nil {
			return err
		}
		for _, filter := range doc.Filters {
			key, name := filter.text("id"), filter.text("name")
			spec, valid := parseFilter(string(filter["spec"]))
			if key == nil || name == nil || !valid {
				continue
			}
			id := importID(source, "filter", *key)
			mapped := spec.ListIDs[:0]
			for _, l := range spec.ListIDs {
				if l == "inbox" {
					mapped = append(mapped, l)
				} else if lists[l] != "" {
					mapped = append(mapped, lists[l])
				}
			}
			spec.ListIDs = mapped
			fields := []taskField{{"name", strings.TrimSpace(*name)}, {"spec", spec}}
			if found, err := exists("filter", id); err != nil {
				return err
			} else if !found {
				last.String = ordering.Between(last.String, "")
				fields = append(fields, taskField{"pos", last.String})
			}
			if err := write("filter", id, fields); err != nil {
				return err
			}
			filters++
		}
		if err := rebuildTree(ctx, tx); err != nil {
			return err
		}
		var held bool
		if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM meta WHERE key='tidy_hold')`).Scan(&held); err != nil || held {
			return err
		}
		return tidySubtasks(ctx, tx, clock, now)
	})
	if err != nil {
		return ImportReport{}, err
	}
	if files == 1 {
		report.Notes = append(report.Notes, "A JSON export holds no attachment content: 1 attachment was not imported.")
	} else if files > 1 {
		report.Notes = append(report.Notes, fmt.Sprintf("A JSON export holds no attachment content: %d attachments were not imported.", files))
	}
	if filters == 1 {
		report.Notes = append(report.Notes, "1 saved filter imported.")
	} else if filters > 1 {
		report.Notes = append(report.Notes, fmt.Sprintf("%d saved filters imported.", filters))
	}
	if longTags == 1 {
		report.Notes = append(report.Notes, "1 tag was longer than 196 bytes and was not imported.")
	} else if longTags > 1 {
		report.Notes = append(report.Notes, fmt.Sprintf("%d tags were longer than 196 bytes and were not imported.", longTags))
	}
	return report, nil
}

func importID(source, kind, key string) string {
	// UUIDv5, URL namespace; re-imports and mixed Rust/Go devices share the same IDs.
	const namespaceURL = "\x6b\xa7\xb8\x11\x9d\xad\x11\xd1\x80\xb4\x00\xc0\x4f\xd4\x30\xc8"
	sum := sha1.Sum([]byte(namespaceURL + "lists-import:" + source + ":" + kind + ":" + key))
	sum[6], sum[8] = sum[6]&0x0f|0x50, sum[8]&0x3f|0x80
	return formatUUID([16]byte(sum[:16]))
}

func priorityValue(name string) int64 {
	for p := int64(1); p <= 3; p++ {
		if priorityName(p) == name {
			return p
		}
	}
	return 0
}

func validImportRepeat(r *repeat) bool {
	switch r.Freq {
	case "daily", "weekly", "monthly", "yearly":
		return r.Interval != nil
	default:
		return false
	}
}

func importDefaultList(ctx context.Context, tx *sql.Tx) (string, error) {
	f, err := loadFields(ctx, tx, "settings", "app")
	if err != nil || !f.flag("inbox_hidden") {
		return "inbox", err
	}
	var list string
	err = tx.QueryRowContext(ctx, `SELECT id FROM lists WHERE deleted=0 AND archived=0 AND id<>'inbox'
		ORDER BY id!=?,pos,id LIMIT 1`, f.text("new_task_list")).Scan(&list)
	if errors.Is(err, sql.ErrNoRows) {
		return "inbox", nil
	}
	return list, err
}
