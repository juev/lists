package main

import (
	"context"
	"crypto/sha1" // UUIDv5 uses SHA-1, not for authentication.
	"database/sql"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"
	"time"

	"github.com/juev/lists/web/internal/hlc"
	"github.com/juev/lists/web/internal/store"
	"golang.org/x/text/cases"
	"golang.org/x/text/language"
)

type listsImportReport struct {
	Source      string   `json:"source"`
	Lists       int      `json:"lists"`
	Tasks       int      `json:"tasks"`
	Attachments int      `json:"attachments"`
	Notes       []string `json:"notes"`
}

func importListsJSON(ctx context.Context, db *sql.DB, data []byte, now time.Time) (listsImportReport, error) {
	parsed, err := store.DecodeImportJSON(data)
	if err != nil {
		return listsImportReport{}, err
	}
	return writeListsImport(ctx, db, parsed, now)
}

// writeListsImport imports preflighted Lists v1 into an existing store. A
// commit error does not certify that the transaction was rolled back.
func writeListsImport(ctx context.Context, db *sql.DB, parsed store.ImportJSON, now time.Time) (listsImportReport, error) {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return listsImportReport{}, err
	}
	defer tx.Rollback()
	clock, err := writeClock(ctx, tx)
	if err != nil {
		return listsImportReport{}, err
	}
	w := importWriter{ctx: ctx, tx: tx, clock: clock, now: now}
	report, err := w.write(parsed)
	if err != nil {
		return listsImportReport{}, err
	}
	if err := tx.Commit(); err != nil {
		return listsImportReport{}, fmt.Errorf("commit Lists import: %w", err)
	}
	return report, nil
}

type importWriter struct {
	ctx   context.Context
	tx    *sql.Tx
	clock hlc.Clock
	now   time.Time
}

func (w *importWriter) set(kind, id string, fields ...newTaskField) error {
	for _, f := range fields {
		raw, err := json.Marshal(f.value)
		if err != nil {
			return err
		}
		if _, err := writeRegister(w.ctx, w.tx, &w.clock, w.now, kind, id, f.key, string(raw)); err != nil {
			return err
		}
	}
	return nil
}

func importID(kind, key string) string {
	const namespaceURL = "\x6b\xa7\xb8\x11\x9d\xad\x11\xd1\x80\xb4\x00\xc0\x4f\xd4\x30\xc8"
	hash := sha1.Sum([]byte(namespaceURL + "lists-import:Lists:" + kind + ":" + key))
	hash[6] = hash[6]&0x0f | 0x50
	hash[8] = hash[8]&0x3f | 0x80
	return formatTaskID(hash[:16])
}

func (w *importWriter) scan(query string, dest ...any) error {
	return w.tx.QueryRowContext(w.ctx, query).Scan(dest...)
}

func (w *importWriter) exec(query string, args ...any) error {
	_, err := w.tx.ExecContext(w.ctx, query, args...)
	return err
}

func (w *importWriter) write(parsed store.ImportJSON) (listsImportReport, error) {
	report := listsImportReport{Source: "Lists", Notes: []string{}}
	if n := parsed.SkippedAttachments; n != 0 {
		word := "attachments were"
		if n == 1 {
			word = "attachment was"
		}
		report.Notes = append(report.Notes, fmt.Sprintf("A JSON export holds no attachment content: %d %s not imported.", n, word))
	}
	noList, err := w.inboxDestination()
	if err != nil {
		return report, err
	}
	lists := make(map[string]string, len(parsed.Lists))
	tasks := make(map[string]string, len(parsed.Tasks))
	for _, l := range parsed.Lists {
		lists[l.ID] = importID("list", l.ID)
	}
	for _, t := range parsed.Tasks {
		tasks[t.ID] = importID("task", t.ID)
	}

	var last string
	if err := w.scan(`SELECT coalesce(max(pos),'') FROM lists WHERE id!='inbox'`, &last); err != nil {
		return report, err
	}
	for _, list := range parsed.Lists {
		if err := w.list(lists[list.ID], list, &last); err != nil {
			return report, err
		}
		report.Lists++
	}
	cursor := make(map[string]string)
	lower := cases.Lower(language.Und)
	written := make(map[string]bool)
	longTags := 0
	for _, task := range parsed.Tasks {
		title := strings.TrimSpace(task.Title)
		if title == "" {
			continue
		}
		id := tasks[task.ID]
		var parent *string
		if task.Parent != nil {
			if p := tasks[*task.Parent]; p != "" && p != id {
				parent = &p
			}
		}
		list := noList
		if remapped := lists[task.List]; task.HasList && remapped != "" {
			list = remapped
		}
		container := "list:" + list
		if parent != nil {
			container = *parent
		}
		pos := taskPosition(cursor[container], "")
		cursor[container] = pos
		var wont *string
		if task.Wont {
			wont = task.Done
		}
		if err := w.set("task", id,
			newTaskField{"title", title}, newTaskField{"list", list}, newTaskField{"parent", parent}, newTaskField{"pos", pos},
			newTaskField{"notes", strings.TrimSpace(task.Notes)}, newTaskField{"start", task.Start}, newTaskField{"due", task.Due},
			newTaskField{"remind", task.Remind}, newTaskField{"priority", importPriority(task.Priority)},
			newTaskField{"done", task.Done}, newTaskField{"wont", wont}, newTaskField{"project", task.Project && parent == nil},
			newTaskField{"repeat", task.Repeat}, newTaskField{"deleted", false}); err != nil {
			return report, err
		}
		for _, raw := range task.Tags {
			name := strings.Join(strings.Fields(lower.String(strings.TrimLeft(strings.TrimSpace(raw), "#"))), "-")
			switch {
			case name == "":
			case len(name) > importTagLimit:
				longTags++
			default:
				if err := w.set("task", id, newTaskField{"tag:" + name, true}); err != nil {
					return report, err
				}
			}
		}
		written[id] = true
		report.Tasks++
	}
	for _, id := range slices.Sorted(maps.Keys(written)) {
		if err := w.projectTask(id); err != nil {
			return report, err
		}
	}
	if err := w.scan(`SELECT coalesce(max(pos),'') FROM filters`, &last); err != nil {
		return report, err
	}
	for _, filter := range parsed.Filters {
		if err := w.filter(filter, lists, &last); err != nil {
			return report, err
		}
	}
	if n := len(parsed.Filters); n != 0 {
		report.Notes = append(report.Notes, fmt.Sprintf("%d saved filter%s imported.", n, importPlural(n)))
	}
	if longTags != 0 {
		verb := "were"
		if longTags == 1 {
			verb = "was"
		}
		report.Notes = append(report.Notes, fmt.Sprintf("%d tag%s %s longer than %d bytes and %s not imported.", longTags, importPlural(longTags), verb, importTagLimit, verb))
	}
	if len(written) != 0 || len(lists) != 0 {
		if err := w.tree(written, lists); err != nil {
			return report, err
		}
	}
	if len(written) != 0 {
		if err := w.tidy(written); err != nil {
			return report, err
		}
	}
	return report, nil
}

const importTagLimit = 196 // S51's 200-byte register key, less "tag:".

func importPlural(n int) string {
	if n == 1 {
		return ""
	}
	return "s"
}

func importPriority(name string) int {
	switch name {
	case "low":
		return 1
	case "medium":
		return 2
	case "high":
		return 3
	default:
		return 0
	}
}

func (w *importWriter) inboxDestination() (string, error) {
	var hidden, choice sql.NullString
	if err := w.scan(`SELECT
		(SELECT value FROM fields WHERE kind='settings' AND id='app' AND field='inbox_hidden'),
		(SELECT value FROM fields WHERE kind='settings' AND id='app' AND field='new_task_list')`, &hidden, &choice); err != nil {
		return "", err
	}
	if strings.TrimSpace(hidden.String) != "true" {
		return "inbox", nil
	}
	var wanted string
	_ = json.Unmarshal([]byte(choice.String), &wanted)
	if wanted == "last" {
		wanted = ""
	} // import has no device-local last-used list
	var id string
	err := w.tx.QueryRowContext(w.ctx, `SELECT coalesce(
		(SELECT id FROM lists WHERE id=? AND id!='inbox' AND deleted=0 AND archived=0),
		(SELECT id FROM lists WHERE id!='inbox' AND deleted=0 AND archived=0 ORDER BY pos,id LIMIT 1), 'inbox')`, wanted).Scan(&id)
	return id, err
}

func (w *importWriter) appendFields(kind, id string, last *string, fields []newTaskField) ([]newTaskField, error) {
	var exists bool
	if err := w.tx.QueryRowContext(w.ctx, `SELECT EXISTS(SELECT 1 FROM fields WHERE kind=? AND id=?)`, kind, id).Scan(&exists); err != nil {
		return nil, err
	}
	if !exists {
		*last = taskPosition(*last, "")
		fields = append(fields, newTaskField{"pos", *last})
		if kind == "list" {
			fields = append(fields, newTaskField{"deleted", false})
		}
	}
	return fields, nil
}

func (w *importWriter) list(id string, list store.ImportList, last *string) error {
	name := strings.TrimSpace(list.Name)
	if name == "" {
		name = "Imported"
	}
	fields := []newTaskField{{"name", name}}
	if list.Color != "" {
		fields = append(fields, newTaskField{"color", cases.Upper(language.Und).String(list.Color)})
	}
	if list.Icon != "" {
		fields = append(fields, newTaskField{"icon", list.Icon})
	}
	if list.HasSort {
		fields = append(fields, newTaskField{"sort", list.Sort})
	}
	if list.HasShowDone {
		fields = append(fields, newTaskField{"show_done", list.ShowDone})
	}
	if list.HasDefaultDue {
		fields = append(fields, newTaskField{"default_due", list.DefaultDueToday})
	}
	if list.HasArchived {
		fields = append(fields, newTaskField{"archived", list.Archived})
	}
	if list.HasDefaultPriority {
		fields = append(fields, newTaskField{"default_priority", importPriority(list.DefaultPriority)})
	}
	fields, err := w.appendFields("list", id, last, fields)
	if err != nil {
		return err
	}
	if err := w.set("list", id, fields...); err != nil {
		return err
	}
	return w.projectList(id)
}

func (w *importWriter) filter(filter store.ExportFilter, lists map[string]string, last *string) error {
	id := importID("filter", filter.ID)
	var spec map[string]json.RawMessage
	if err := json.Unmarshal(filter.Spec, &spec); err != nil {
		return err
	}
	if raw, ok := spec["list_ids"]; ok {
		var ids []string
		if err := json.Unmarshal(raw, &ids); err != nil {
			return err
		}
		keep := ids[:0]
		for _, id := range ids {
			if id == "inbox" {
				keep = append(keep, id)
			} else if remapped := lists[id]; remapped != "" {
				keep = append(keep, remapped)
			}
		}
		if len(keep) == 0 {
			delete(spec, "list_ids")
		} else {
			raw, err := json.Marshal(keep)
			if err != nil {
				return err
			}
			spec["list_ids"] = raw
		}
	}
	fields, err := w.appendFields("filter", id, last, []newTaskField{{"name", strings.TrimSpace(filter.Name)}, {"spec", spec}})
	if err != nil {
		return err
	}
	if err := w.set("filter", id, fields...); err != nil {
		return err
	}
	return w.projectFilter(id)
}
