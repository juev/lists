package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"strings"
	"time"

	"github.com/juev/lists/web/internal/store"
)

func duplicateTask(ctx context.Context, db *sql.DB, id string, now time.Time) (store.OpenTask, []taskEdit, error) {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return store.OpenTask{}, nil, err
	}
	defer tx.Rollback()
	task, err := store.Task(ctx, tx, id)
	if err != nil {
		return task, nil, err
	}
	parent := ""
	if task.ParentID != nil {
		parent = *task.ParentID
	}
	var lo, hi string
	if err := tx.QueryRowContext(ctx, `WITH anchor AS (SELECT pos,id FROM tasks WHERE id=?1 AND eff_deleted=0 AND log_of IS NULL)
		SELECT coalesce((SELECT pos FROM anchor),''), coalesce((
		SELECT s.pos FROM tasks s WHERE s.eff_deleted=0 AND s.log_of IS NULL AND s.eff_parent IS nullif(?2,'')
		AND (?2!='' OR s.eff_list=?3) AND (NOT EXISTS(SELECT 1 FROM anchor) OR (s.pos,s.id)>(SELECT pos,id FROM anchor))
		ORDER BY s.pos,s.id LIMIT 1),'')`, id, parent, task.ListID).Scan(&lo, &hi); err != nil {
		return task, nil, err
	}
	copy, edits, err := copyTask(ctx, tx, task, parent, taskPosition(lo, hi), now)
	if err != nil {
		return copy, nil, err
	}
	return copy, edits, tx.Commit()
}

func copyTask(ctx context.Context, tx *sql.Tx, source store.OpenTask, parent, pos string, now time.Time) (store.OpenTask, []taskEdit, error) {
	start, due := source.Start, source.Due
	if parent == "" {
		var todayDue bool
		var startSetting sql.NullString
		if err := tx.QueryRowContext(ctx, `SELECT default_due,(SELECT value FROM fields WHERE kind='settings' AND id='app' AND field='new_task_start')
			FROM lists WHERE id=? AND deleted=0`, source.ListID).Scan(&todayDue, &startSetting); err != nil {
			return store.OpenTask{}, nil, err
		}
		if start == nil && due == nil && todayDue {
			day := now.Format(time.DateOnly)
			due = &day
		}
		var days *uint32
		if start == nil && !source.Project && startSetting.Valid && json.Unmarshal([]byte(startSetting.String), &days) == nil && days != nil && *days <= 365 {
			at := now.AddDate(0, 0, int(*days)).Format(time.DateOnly)
			if due != nil {
				if day, ok := splitOccurrenceDate(*due); ok {
					at = min(at, day.Format(time.DateOnly))
				}
			}
			start = &at
		}
	}
	var fields []newTaskField
	for _, f := range []struct {
		key   string
		value *string
	}{{"due", due}, {"start", start}, {"remind", source.Remind}} {
		if f.value != nil && *f.value != "" {
			fields = append(fields, newTaskField{f.key, *f.value})
		}
	}
	if source.Notes != "" {
		fields = append(fields, newTaskField{"notes", source.Notes})
	}
	if source.Priority != 0 {
		fields = append(fields, newTaskField{"priority", source.Priority})
	}
	if source.Repeat != nil {
		fields = append(fields, newTaskField{"repeat", source.Repeat})
	}
	if source.Project {
		fields = append(fields, newTaskField{"project", true})
	}
	for _, tag := range source.Tags {
		fields = append(fields, newTaskField{"tag:" + tag, true})
	}
	copy, edits, err := insertTaskTx(ctx, tx, strings.TrimSpace(source.Title), source.ListID, pos, parent, fields, now)
	if err != nil {
		return copy, nil, err
	}
	if files, err := copyAttachments(ctx, tx, source.ID, copy.ID, now); err != nil {
		return copy, nil, err
	} else {
		edits = append(edits, files...)
	}
	rows, err := tx.QueryContext(ctx, `SELECT id FROM tasks WHERE eff_parent=? AND deleted=0 AND purged=0 ORDER BY pos,id`, source.ID)
	if err != nil {
		return copy, nil, err
	}
	defer rows.Close()
	var children []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return copy, nil, err
		}
		if id != copy.ID {
			children = append(children, id)
		}
	}
	if err := rows.Err(); err != nil {
		return copy, nil, err
	}
	last := ""
	for _, id := range children {
		child, err := store.Task(ctx, tx, id)
		if err != nil {
			return copy, nil, err
		}
		last = taskPosition(last, "")
		_, childEdits, err := copyTask(ctx, tx, child, copy.ID, last, now)
		if err != nil {
			return copy, nil, err
		}
		edits = append(edits, childEdits...)
	}
	copy, err = store.Task(ctx, tx, copy.ID)
	return copy, edits, err
}

func copyAttachments(ctx context.Context, tx *sql.Tx, source, target string, now time.Time) ([]taskEdit, error) {
	rows, err := tx.QueryContext(ctx, `SELECT name,mime,size,sha256 FROM attachments WHERE task_id=? AND deleted=0 ORDER BY id`, source)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	type file struct {
		name, mime, hash string
		size             int64
	}
	var files []file
	for rows.Next() {
		var f file
		if err := rows.Scan(&f.name, &f.mime, &f.size, &f.hash); err != nil {
			return nil, err
		}
		files = append(files, f)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	var edits []taskEdit
	for _, f := range files {
		id, err := newID(now)
		if err != nil {
			return nil, err
		}
		if _, err = tx.ExecContext(ctx, `INSERT INTO attachments(id) VALUES(?)`, id); err != nil {
			return nil, err
		}
		for _, field := range []newTaskField{{"task", target}, {"name", f.name}, {"mime", f.mime}, {"size", f.size}, {"sha256", f.hash}, {"deleted", false}} {
			value, err := json.Marshal(field.value)
			if err != nil {
				return nil, err
			}
			edit, err := writeFieldTx(ctx, tx, "attachment", id, field.key, string(value), "", now)
			if err != nil {
				return nil, err
			}
			edit.keepOnUndo = true
			edit.deleteOnUndo = field.key == "deleted"
			edits = append(edits, edit)
		}
	}
	return edits, nil
}
