package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/juev/lists/core/internal/hlc"
	"github.com/juev/lists/core/internal/registers"
)

// RenameTask changes a title and its sync register in the same transaction.
func RenameTask(ctx context.Context, db *sql.DB, id, title string, now time.Time) error {
	title = strings.TrimSpace(title)
	if title == "" || !utf8.ValidString(title) {
		return errors.New("invalid title")
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var schema string
	if err := tx.QueryRowContext(ctx, `SELECT value FROM meta WHERE key='schema_version'`).Scan(&schema); err != nil {
		return err
	}
	if schema != "2" {
		return errors.New("unsupported Lists database schema; expected version 2")
	}
	var device, last string
	if err := tx.QueryRowContext(ctx, `SELECT value, (SELECT max(stamp) FROM fields) FROM meta WHERE key='device'`).Scan(&device, &last); err != nil {
		return err
	}
	if !hlc.Valid(last) {
		return errors.New("invalid stored clock")
	}
	stamp := hlc.New(device, last)
	value, err := json.Marshal(title)
	if err != nil {
		return err
	}
	changed, err := registers.Apply(ctx, tx, registers.Change{
		Kind: "task", ID: id, Field: "title", Value: value, Stamp: stamp.Tick(uint64(max(0, now.UnixMilli()))),
	}, true)
	if err != nil {
		return err
	}
	if !changed {
		return errors.New("title stamp did not advance")
	}
	// shortcut: this operation projects only the title, replace with the shared materializer before wiring Undo or general edits.
	res, err := tx.ExecContext(ctx, `UPDATE tasks SET title=? WHERE id=? AND purged=0`, title, id)
	if err != nil {
		return err
	}
	count, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if count != 1 {
		return errors.New("task title was not updated")
	}
	return tx.Commit()
}
