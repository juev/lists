package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// ImportThings reads a private copy of the selected database and its WAL.
func ImportThings(ctx context.Context, db *sql.DB, path string, now time.Time) (ImportReport, error) {
	info, err := os.Stat(path)
	if err != nil {
		return ImportReport{}, err
	}
	if info.IsDir() {
		path = filepath.Join(path, "main.sqlite")
	}
	dir, err := os.MkdirTemp("", "lists-things-")
	if err != nil {
		return ImportReport{}, err
	}
	defer os.RemoveAll(dir)
	snapshot := filepath.Join(dir, "main.sqlite")
	if err := copyThingsDatabase(path, snapshot); err != nil {
		return ImportReport{}, err
	}
	uri := url.URL{Scheme: "file", Path: snapshot, RawQuery: "mode=ro&_pragma=trusted_schema(0)"}
	source, err := sql.Open("sqlite3", uri.String())
	if err != nil {
		return ImportReport{}, err
	}
	defer source.Close()
	var check string
	if err := source.QueryRowContext(ctx, `PRAGMA quick_check(1)`).Scan(&check); err != nil {
		return ImportReport{}, err
	}
	if check != "ok" {
		return ImportReport{}, errors.New("Things database snapshot failed SQLite integrity check")
	}
	doc, notes, err := readThings(ctx, source, now)
	if err != nil {
		return ImportReport{}, fmt.Errorf("cannot read Things database: %w", err)
	}
	return writeImport(ctx, db, "Things", doc, notes, now)
}

func copyThingsDatabase(source, dest string) error {
	var before [2]os.FileInfo
	suffixes := []string{"", "-wal"}
	for i, suffix := range suffixes {
		info, err := os.Stat(source + suffix)
		if i == 1 && errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return err
		}
		if !info.Mode().IsRegular() {
			return errors.New("Things database and WAL must be regular files")
		}
		before[i] = info
	}
	for i, suffix := range suffixes {
		if before[i] == nil {
			continue
		}
		if err := copyThingsFile(source+suffix, dest+suffix, before[i].Size()); err != nil {
			return err
		}
	}
	// A live writer must not turn the copies into a mixture of two generations.
	for i, suffix := range suffixes {
		after, err := os.Stat(source + suffix)
		if before[i] == nil && errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil || before[i] == nil || !os.SameFile(before[i], after) || before[i].Size() != after.Size() || !before[i].ModTime().Equal(after.ModTime()) {
			return errors.New("Things database changed during the copy; retry or select a backup")
		}
	}
	return nil
}

func copyThingsFile(source, dest string, size int64) error {
	in, err := os.Open(source)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dest, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	_, err = io.CopyN(out, in, size)
	return errors.Join(err, out.Close())
}

type thingsRow struct {
	id, title, notes, area, project, heading, template       string
	kind, status, start, startDate, deadline, reminder, next int64
	trashed, paused                                          bool
	stop                                                     sql.NullFloat64
	rule                                                     []byte
}

func readThings(ctx context.Context, db *sql.DB, now time.Time) (doc importDocument, notes []string, err error) {
	var isThings bool
	if err = db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='TMTask')`).Scan(&isThings); err != nil {
		return
	}
	if !isThings {
		err = errors.New("SQLite database is not from Things 3")
		return
	}
	var versionXML string
	version := "unknown"
	if db.QueryRowContext(ctx, `SELECT value FROM Meta WHERE key='databaseVersion'`).Scan(&versionXML) == nil {
		if v, ok := thingsPlist([]byte(versionXML)).(int64); ok {
			version = strconv.FormatInt(v, 10)
		}
	}
	areas := map[string]bool{}
	if err = forThingsRows(ctx, db, `SELECT uuid,coalesce(title,'') FROM TMArea ORDER BY "index"`, func(rs *sql.Rows) error {
		var key, name string
		if err := rs.Scan(&key, &name); err != nil {
			return err
		}
		areas[key] = true
		doc.Lists = append(doc.Lists, importRow{"id": importText(key), "name": importText(name)})
		return nil
	}); err != nil {
		return
	}
	tags := map[string][]string{}
	if err = forThingsRows(ctx, db, `SELECT x.tasks,t.title FROM TMTaskTag x JOIN TMTag t ON t.uuid=x.tags WHERE t.title IS NOT NULL`, func(rs *sql.Rows) error {
		var id, tag string
		if err := rs.Scan(&id, &tag); err != nil {
			return err
		}
		tags[id] = append(tags[id], tag)
		return nil
	}); err != nil {
		return
	}
	var rows []*thingsRow
	byID := map[string]*thingsRow{}
	if err = forThingsRows(ctx, db, `SELECT uuid,coalesce(type,0),coalesce(status,0),coalesce(trashed,0)!=0,coalesce(title,''),coalesce(notes,''),coalesce(start,1),
		coalesce(startDate,0),coalesce(deadline,0),coalesce(reminderTime,0),stopDate,coalesce(area,''),coalesce(project,''),coalesce(heading,''),
		rt1_recurrenceRule,coalesce(rt1_repeatingTemplate,''),coalesce(rt1_instanceCreationPaused,0)!=0,coalesce(rt1_nextInstanceStartDate,0)
		FROM TMTask ORDER BY "index",creationDate`, func(rs *sql.Rows) error {
		r := new(thingsRow)
		if err := rs.Scan(&r.id, &r.kind, &r.status, &r.trashed, &r.title, &r.notes, &r.start, &r.startDate, &r.deadline, &r.reminder,
			&r.stop, &r.area, &r.project, &r.heading, &r.rule, &r.template, &r.paused, &r.next); err != nil {
			return err
		}
		rows = append(rows, r)
		byID[r.id] = r
		return nil
	}); err != nil {
		return
	}
	projectOf := func(r *thingsRow) string {
		if r.project != "" {
			return r.project
		}
		if h := byID[r.heading]; h != nil {
			return h.project
		}
		return ""
	}
	gone := func(r *thingsRow) bool {
		p, h := byID[projectOf(r)], byID[r.heading]
		return r.trashed || p != nil && p.trashed || h != nil && h.trashed
	}
	open := map[string]*thingsRow{}
	for _, r := range rows {
		if r.template != "" && r.status == 0 && !gone(r) && (open[r.template] == nil || r.startDate >= open[r.template].startDate) {
			open[r.template] = r
		}
	}
	rules := map[string]any{}
	kept := map[string]bool{}
	var paused, textRules, someday, headings, trashed int
	for _, r := range rows {
		if r.rule == nil || gone(r) {
			continue
		}
		if r.paused {
			paused++
			continue
		}
		target := r.id
		if instance := open[r.id]; instance != nil {
			target = instance.id
		} else {
			kept[target] = true
		}
		value := thingsPlist(r.rule)
		if rule := thingsRepeat(value); rule != nil {
			rules[target] = rule
		} else if value == nil {
			rules[target] = "?"
		} else {
			raw, _ := json.Marshal(value)
			rules[target] = string(raw)
		}
	}
	finishes := map[string]json.RawMessage{}
	finished := func(stop sql.NullFloat64, fallback json.RawMessage) json.RawMessage {
		if stop.Valid {
			local := time.Unix(int64(stop.Float64), 0).In(now.Location())
			if local.Year() >= 0 && local.Year() <= 9999 {
				return importText(local.Format("2006-01-02T15:04"))
			}
		}
		return fallback
	}
	nowMinute := importText(now.Format("2006-01-02T15:04"))
	closeTask := func(task importRow, status int64, done json.RawMessage) {
		if status == 2 || status == 3 {
			task["done"] = done
		}
		if status == 2 {
			task["wontDo"] = json.RawMessage("true")
		}
	}
	for _, r := range rows {
		if r.kind == 2 {
			if !gone(r) {
				headings++
			}
			continue
		}
		if gone(r) {
			trashed++
			continue
		}
		if r.rule != nil && !kept[r.id] {
			continue
		}
		body := strings.TrimSpace(r.notes)
		task := importRow{"id": importText(r.id), "title": importText(r.title)}
		area := r.area
		if r.kind == 0 {
			if p := byID[projectOf(r)]; p != nil {
				task["parent"] = importText(p.id)
				if area == "" {
					area = p.area
				}
			}
		}
		if areas[area] {
			task["list"] = importText(area)
		}
		if r.kind == 1 {
			task["project"] = json.RawMessage("true")
		}
		start := thingsDate(r.startDate)
		if start.IsZero() && kept[r.id] {
			start = thingsDate(r.next)
		}
		if !start.IsZero() {
			task["start"] = importText(start.Format(dateLayout))
			hour, minute := r.reminder>>26, (r.reminder>>20)&63
			if r.reminder > 0 && hour < 24 && minute < 60 {
				task["remind"] = importText(fmt.Sprintf("%sT%02d:%02d", start.Format(dateLayout), hour, minute))
			}
		}
		if due := thingsDate(r.deadline); !due.IsZero() {
			task["due"] = importText(due.Format(dateLayout))
		}
		labels := tags[r.id]
		if r.start == 2 {
			someday++
			labels = append(labels, "someday")
		}
		task["tags"], _ = json.Marshal(labels)
		finishes[r.id] = finished(r.stop, nowMinute)
		closeTask(task, r.status, finishes[r.id])
		switch r := rules[r.id].(type) {
		case *repeat:
			task["repeat"], _ = json.Marshal(r)
		case string:
			textRules++
			body = strings.TrimSpace(body + "\nThings repeat: " + r)
		}
		task["notes"] = importText(body)
		doc.Tasks = append(doc.Tasks, task)
	}
	if err = forThingsRows(ctx, db, `SELECT uuid,task,coalesce(title,''),coalesce(status,0),stopDate FROM TMChecklistItem ORDER BY task,"index"`, func(rs *sql.Rows) error {
		var id, parent, title string
		var status int64
		var stop sql.NullFloat64
		if err := rs.Scan(&id, &parent, &title, &status, &stop); err != nil {
			return err
		}
		if fallback := finishes[parent]; fallback != nil {
			task := importRow{"id": importText(id), "parent": importText(parent), "title": importText(title)}
			closeTask(task, status, finished(stop, fallback))
			doc.Tasks = append(doc.Tasks, task)
		}
		return nil
	}); err != nil {
		return
	}
	if version != "29" {
		notes = append(notes, "The import knows Things databases of version 29 (Things 3.24); this one is version "+version+".")
	}
	for _, line := range []struct {
		count           int
		one, many, tail string
	}{
		{someday, "task was", "tasks were", `in Someday: they got the tag "someday".`},
		{headings, "heading was", "headings were", "not imported; their tasks stay in the project."},
		{trashed, "task was", "tasks were", "in the Trash and not imported."},
		{paused, "repeating task was", "repeating tasks were", "paused and not imported."},
		{textRules, "repeat rule was", "repeat rules were", "not expressible here; the rule was added to the notes of the task."},
	} {
		if line.count == 1 {
			notes = append(notes, "1 "+line.one+" "+line.tail)
		} else if line.count > 1 {
			notes = append(notes, fmt.Sprintf("%d %s %s", line.count, line.many, line.tail))
		}
	}
	return
}

func forThingsRows(ctx context.Context, db *sql.DB, query string, scan func(*sql.Rows) error) error {
	rows, err := db.QueryContext(ctx, query)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		if err := scan(rows); err != nil {
			return err
		}
	}
	return rows.Err()
}

func thingsDate(raw int64) time.Time {
	y, m, d := int(raw>>16), time.Month((raw>>12)&15), int((raw>>7)&31)
	if raw <= 0 || y >= 4000 {
		return time.Time{}
	}
	date := time.Date(y, m, d, 0, 0, 0, 0, time.UTC)
	if date.Year() != y || date.Month() != m || date.Day() != d {
		return time.Time{}
	}
	return date
}
