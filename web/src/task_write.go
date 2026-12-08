package main

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/juev/lists/web/internal/hlc"
)

func renameTask(ctx context.Context, db *sql.DB, id, title string, now time.Time) error {
	title = strings.TrimSpace(title)
	if title == "" || !utf8.ValidString(title) || id == "" || len(id) > 200 || !utf8.ValidString(id) {
		return errors.New("invalid task id or title")
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()

	var schema, derived, device, last string
	if err := tx.QueryRowContext(ctx, `SELECT
		coalesce((SELECT value FROM meta WHERE key='schema_version'), ''),
		coalesce((SELECT value FROM meta WHERE key='derived_version'), ''),
		coalesce((SELECT value FROM meta WHERE key='device'), ''),
		coalesce((SELECT max(stamp) FROM fields), '')`).Scan(&schema, &derived, &device, &last); err != nil {
		return err
	}
	if schema != "2" || derived != "5" {
		return errors.New("unsupported data schema")
	}
	if !hlc.Valid("000000000000-0000-"+device) || (last != "" && !hlc.Valid(last)) {
		return errors.New("invalid stored clock")
	}
	clock := hlc.New(device, last)
	stamp := clock.Tick(uint64(max(0, now.UnixMilli())))
	if !hlc.Valid(stamp) {
		return errors.New("clock exceeds the stamp range")
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO fields(kind,id,field,value,stamp,dirty)
		VALUES('task',?,'title',json_quote(?),?,1)
		ON CONFLICT(kind,id,field) DO UPDATE SET value=excluded.value, stamp=excluded.stamp, dirty=1`, id, title, stamp); err != nil {
		return err
	}
	updated, err := tx.ExecContext(ctx, `UPDATE tasks SET title=? WHERE id=? AND purged=0`, title, id)
	if err != nil {
		return err
	}
	count, err := updated.RowsAffected()
	if err != nil {
		return err
	}
	if count != 1 {
		return sql.ErrNoRows
	}
	return tx.Commit()
}
