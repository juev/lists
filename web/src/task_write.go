package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/juev/lists/web/internal/hlc"
)

var errInvalidTaskID = errors.New("invalid task id")
var errInvalidTitle = errors.New("invalid task title")
var errSubtaskField = errors.New("a subtask has a title only")

type taskEdit struct {
	id, field, before, previousStamp, written string
}

func renameTask(ctx context.Context, db *sql.DB, id, title string, now time.Time) error {
	_, err := editTaskText(ctx, db, id, "title", title, now)
	return err
}

func editTaskText(ctx context.Context, db *sql.DB, id, field, text string, now time.Time) (taskEdit, error) {
	if field == "title" {
		text = strings.TrimSpace(text)
	}
	if (field == "title" && text == "") || !utf8.ValidString(text) {
		return taskEdit{}, errInvalidTitle
	}
	value, _ := json.Marshal(text)
	return writeTaskField(ctx, db, id, field, string(value), "", now)
}

func writeTaskField(ctx context.Context, db *sql.DB, id, field, value, expected string, now time.Time) (taskEdit, error) {
	var edit taskEdit
	if id == "" || len(id) > 200 || !utf8.ValidString(id) {
		return edit, errInvalidTaskID
	}
	var projection string
	switch field {
	case "title":
		projection = `UPDATE tasks SET title=? WHERE id=? AND purged=0`
	case "notes":
		projection = `UPDATE tasks SET notes=? WHERE id=? AND purged=0`
	case "priority":
		projection = `UPDATE tasks SET priority=? WHERE id=? AND purged=0`
	default:
		return edit, errors.New("unsupported task field")
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return edit, err
	}
	defer tx.Rollback()

	var schema, derived, device, last string
	if err := tx.QueryRowContext(ctx, `SELECT
		coalesce((SELECT value FROM meta WHERE key='schema_version'), ''),
		coalesce((SELECT value FROM meta WHERE key='derived_version'), ''),
		coalesce((SELECT value FROM meta WHERE key='device'), ''),
		coalesce((SELECT max(stamp) FROM fields), '')`).Scan(&schema, &derived, &device, &last); err != nil {
		return edit, err
	}
	if schema != "2" || derived != "5" {
		return edit, errors.New("unsupported data schema")
	}
	if !hlc.Valid("000000000000-0000-"+device) || (last != "" && !hlc.Valid(last)) {
		return edit, errors.New("invalid stored clock")
	}
	edit.id, edit.field, edit.before = id, field, "null"
	err = tx.QueryRowContext(ctx, `SELECT value,stamp FROM fields WHERE kind='task' AND id=? AND field=?`, id, field).Scan(&edit.before, &edit.previousStamp)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return taskEdit{}, err
	}
	if expected != "" && edit.previousStamp != expected {
		return taskEdit{}, nil
	}
	if field != "title" {
		var subtask bool
		if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM tasks t JOIN tasks p ON p.id=t.eff_parent WHERE t.id=? AND t.purged=0 AND p.project=0)`, id).Scan(&subtask); err != nil {
			return edit, err
		}
		if subtask {
			if expected != "" {
				return taskEdit{}, nil
			}
			return edit, errSubtaskField
		}
	}
	clock := hlc.New(device, last)
	stamp := clock.Tick(uint64(max(0, now.UnixMilli())))
	if !hlc.Valid(stamp) {
		return edit, errors.New("clock exceeds the stamp range")
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO fields(kind,id,field,value,stamp,dirty)
		VALUES('task',?,?,?,?,1)
		ON CONFLICT(kind,id,field) DO UPDATE SET value=excluded.value, stamp=excluded.stamp, dirty=1`, id, field, value, stamp); err != nil {
		return edit, err
	}
	var projected any
	if field == "priority" {
		var n int64
		if err := json.Unmarshal([]byte(value), &n); err != nil {
			return edit, err
		}
		projected = min(3, max(0, n))
	} else {
		var text string
		if err := json.Unmarshal([]byte(value), &text); err != nil {
			return edit, err
		}
		projected = text
	}
	updated, err := tx.ExecContext(ctx, projection, projected, id)
	if err != nil {
		return edit, err
	}
	count, err := updated.RowsAffected()
	if err != nil {
		return edit, err
	}
	if count != 1 {
		return edit, sql.ErrNoRows
	}
	if err := tx.Commit(); err != nil {
		return edit, err
	}
	edit.written = stamp
	return edit, nil
}
