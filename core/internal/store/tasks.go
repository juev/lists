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
	return setTaskText(ctx, db, id, "title", title, now)
}

func SetTaskNotes(ctx context.Context, db *sql.DB, id, notes string, now time.Time) error {
	if !utf8.ValidString(notes) {
		return errors.New("invalid notes")
	}
	return setTaskText(ctx, db, id, "notes", notes, now)
}

func setTaskText(ctx context.Context, db *sql.DB, id, field, text string, now time.Time) error {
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
	if field == "notes" {
		var subtask bool
		if err := tx.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM tasks t JOIN tasks p ON p.id=t.eff_parent
			WHERE t.id=? AND p.project=0)`, id).Scan(&subtask); err != nil {
			return err
		}
		if subtask {
			return errors.New("a subtask has a title only")
		}
	}
	var device, last string
	if err := tx.QueryRowContext(ctx, `SELECT value, (SELECT max(stamp) FROM fields) FROM meta WHERE key='device'`).Scan(&device, &last); err != nil {
		return err
	}
	if !hlc.Valid(last) {
		return errors.New("invalid stored clock")
	}
	stamp := hlc.New(device, last)
	value, err := json.Marshal(text)
	if err != nil {
		return err
	}
	changed, err := registers.Apply(ctx, tx, registers.Change{
		Kind: "task", ID: id, Field: field, Value: value, Stamp: stamp.Tick(uint64(max(0, now.UnixMilli()))),
	}, true)
	if err != nil {
		return err
	}
	if !changed {
		return errors.New("task field stamp did not advance")
	}
	if err := materializeTask(ctx, tx, id); err != nil {
		return err
	}
	if err := rebuildTree(ctx, tx); err != nil {
		return err
	}
	return tx.Commit()
}
