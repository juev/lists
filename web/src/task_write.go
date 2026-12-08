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

var errInvalidTitle = errors.New("invalid task id or title")

type titleEdit struct {
	id, before, previousStamp, written string
}

func renameTask(ctx context.Context, db *sql.DB, id, title string, now time.Time) error {
	_, err := editTitle(ctx, db, id, title, now)
	return err
}

func editTitle(ctx context.Context, db *sql.DB, id, title string, now time.Time) (titleEdit, error) {
	title = strings.TrimSpace(title)
	if title == "" || !utf8.ValidString(title) || id == "" || len(id) > 200 || !utf8.ValidString(id) {
		return titleEdit{}, errInvalidTitle
	}
	value, _ := json.Marshal(title)
	return writeTitle(ctx, db, id, string(value), "", now)
}

func writeTitle(ctx context.Context, db *sql.DB, id, value, expected string, now time.Time) (titleEdit, error) {
	var edit titleEdit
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
	edit.id, edit.before = id, "null"
	err = tx.QueryRowContext(ctx, `SELECT value,stamp FROM fields WHERE kind='task' AND id=? AND field='title'`, id).Scan(&edit.before, &edit.previousStamp)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return titleEdit{}, err
	}
	if expected != "" && edit.previousStamp != expected {
		return titleEdit{}, nil
	}
	clock := hlc.New(device, last)
	stamp := clock.Tick(uint64(max(0, now.UnixMilli())))
	if !hlc.Valid(stamp) {
		return edit, errors.New("clock exceeds the stamp range")
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO fields(kind,id,field,value,stamp,dirty)
		VALUES('task',?,'title',?,?,1)
		ON CONFLICT(kind,id,field) DO UPDATE SET value=excluded.value, stamp=excluded.stamp, dirty=1`, id, value, stamp); err != nil {
		return edit, err
	}
	var title string
	_ = json.Unmarshal([]byte(value), &title)
	updated, err := tx.ExecContext(ctx, `UPDATE tasks SET title=? WHERE id=? AND purged=0`, title, id)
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
