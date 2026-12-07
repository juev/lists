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
	return setTaskField(ctx, db, id, "title", title, now)
}

func SetTaskNotes(ctx context.Context, db *sql.DB, id, notes string, now time.Time) error {
	if !utf8.ValidString(notes) {
		return errors.New("invalid notes")
	}
	return setTaskField(ctx, db, id, "notes", notes, now)
}

func SetTaskDeleted(ctx context.Context, db *sql.DB, id string, deleted bool, now time.Time) error {
	return setTaskField(ctx, db, id, "deleted", deleted, now)
}

func SetTaskDate(ctx context.Context, db *sql.DB, id, field, value string, now time.Time) error {
	if field != "start" && field != "due" {
		return errors.New("invalid task date field")
	}
	if value == "" {
		return setTaskField(ctx, db, id, field, nil, now)
	}
	layout := dateLayout
	if len(value) > len(dateLayout) {
		layout = "2006-01-02T15:04"
	}
	date, err := time.Parse(layout, value)
	if err != nil || date.Format(layout) != value {
		return errors.New("invalid task date")
	}
	return setTaskField(ctx, db, id, field, value, now)
}

func SetTaskPriority(ctx context.Context, db *sql.DB, id string, priority int, now time.Time) error {
	if priority < 0 || priority > 3 {
		return errors.New("invalid priority")
	}
	return setTaskField(ctx, db, id, "priority", priority, now)
}

func setTaskField(ctx context.Context, db *sql.DB, id, field string, value any, now time.Time) error {
	return writeTask(ctx, db, id, now, func(tx *sql.Tx) ([]taskField, error) {
		var subtask bool
		if err := tx.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM tasks p WHERE p.id=t.eff_parent AND p.project=0)
			FROM tasks t WHERE t.id=? AND t.purged=0`, id).Scan(&subtask); err != nil {
			return nil, err
		}
		if field != "title" && field != "deleted" && subtask {
			return nil, errors.New("a subtask has a title only")
		}
		return []taskField{{field, value}}, nil
	})
}

type taskField struct {
	name  string
	value any
}

type taskWrite struct {
	id     string
	fields []taskField
}

func writeTask(ctx context.Context, db *sql.DB, id string, now time.Time, prepare func(*sql.Tx) ([]taskField, error)) error {
	return writeTasks(ctx, db, now, func(tx *sql.Tx) ([]taskWrite, error) {
		fields, err := prepare(tx)
		return []taskWrite{{id, fields}}, err
	})
}

func writeTasks(ctx context.Context, db *sql.DB, now time.Time, prepare func(*sql.Tx) ([]taskWrite, error)) error {
	return writeTransaction(ctx, db, func(tx *sql.Tx) error {
		tasks, err := prepare(tx)
		if err != nil || len(tasks) == 0 {
			return err
		}
		clock, err := loadWriteClock(ctx, tx)
		if err != nil {
			return err
		}
		for _, task := range tasks {
			if err := writeFields(ctx, tx, clock, now, "task", task.id, task.fields); err != nil {
				return err
			}
			if err := materializeTask(ctx, tx, task.id); err != nil {
				return err
			}
		}
		return rebuildTree(ctx, tx)
	})
}

func writeTransaction(ctx context.Context, db *sql.DB, write func(*sql.Tx) error) error {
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
	if err := write(tx); err != nil {
		return err
	}
	return tx.Commit()
}

func loadWriteClock(ctx context.Context, tx *sql.Tx) (*hlc.Clock, error) {
	var device string
	var last sql.NullString
	if err := tx.QueryRowContext(ctx, `SELECT value, (SELECT max(stamp) FROM fields) FROM meta WHERE key='device'`).Scan(&device, &last); err != nil {
		return nil, err
	}
	if last.Valid && !hlc.Valid(last.String) {
		return nil, errors.New("invalid stored clock")
	}
	clock := hlc.New(device, last.String)
	return &clock, nil
}

func writeFields(ctx context.Context, tx *sql.Tx, clock *hlc.Clock, now time.Time, kind, id string, fields []taskField) error {
	for _, field := range fields {
		value, err := json.Marshal(field.value)
		if err != nil {
			return err
		}
		changed, err := registers.Apply(ctx, tx, registers.Change{
			Kind: kind, ID: id, Field: field.name, Value: value, Stamp: clock.Tick(uint64(max(0, now.UnixMilli()))),
		}, true)
		if err != nil {
			return err
		}
		if !changed {
			return errors.New("field stamp did not advance")
		}
	}
	return nil
}
