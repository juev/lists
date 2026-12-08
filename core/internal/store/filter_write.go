package store

import (
	"context"
	"database/sql"
	"errors"
	"reflect"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/juev/lists/core/internal/ordering"
)

var ErrFilterName = errors.New("invalid filter name")
var ErrFilterSpec = errors.New("invalid filter specification")

// SaveFilter creates a filter when id is empty, otherwise updates its name and criteria.
func SaveFilter(ctx context.Context, db *sql.DB, id, name, raw string, now time.Time) (string, error) {
	name = strings.TrimSpace(name)
	if name == "" || !utf8.ValidString(name) {
		return "", ErrFilterName
	}
	spec, ok := parseFilter(raw)
	if !ok || !utf8.ValidString(raw) {
		return "", ErrFilterSpec
	}
	create := id == ""
	if create {
		id = newTaskID(now)
	}
	err := writeFilter(ctx, db, id, now, func(tx *sql.Tx) ([]taskField, error) {
		if create {
			var last sql.NullString
			if err := tx.QueryRowContext(ctx, `SELECT max(pos) FROM filters`).Scan(&last); err != nil {
				return nil, err
			}
			return []taskField{{"name", name}, {"spec", spec}, {"pos", ordering.Between(last.String, "")}}, nil
		}
		var oldName, oldRaw string
		if err := tx.QueryRowContext(ctx, `SELECT name,spec FROM filters WHERE id=? AND deleted=0`, id).Scan(&oldName, &oldRaw); err != nil {
			return nil, err
		}
		var fields []taskField
		if name != oldName {
			fields = append(fields, taskField{"name", name})
		}
		old, valid := parseFilter(oldRaw)
		if !valid || !reflect.DeepEqual(old, spec) {
			fields = append(fields, taskField{"spec", spec})
		}
		return fields, nil
	})
	if err != nil {
		return "", err
	}
	return id, nil
}

func DeleteFilter(ctx context.Context, db *sql.DB, id string, now time.Time) error {
	return writeFilter(ctx, db, id, now, func(*sql.Tx) ([]taskField, error) {
		return []taskField{{"deleted", true}}, nil
	})
}

func writeFilter(ctx context.Context, db *sql.DB, id string, now time.Time, prepare func(*sql.Tx) ([]taskField, error)) error {
	return writeTransaction(ctx, db, func(tx *sql.Tx) error {
		fields, err := prepare(tx)
		if err != nil || len(fields) == 0 {
			return err
		}
		clock, err := loadWriteClock(ctx, tx)
		if err != nil {
			return err
		}
		if err := writeFields(ctx, tx, clock, now, "filter", id, fields); err != nil {
			return err
		}
		return materializeFilter(ctx, tx, id)
	})
}

func materializeFilter(ctx context.Context, tx *sql.Tx, id string) error {
	f, err := loadFields(ctx, tx, "filter", id)
	if err != nil {
		return err
	}
	spec := f.object("spec")
	if spec == "" {
		spec = "{}"
	}
	_, err = tx.ExecContext(ctx, `INSERT OR REPLACE INTO filters(id,name,spec,pos,deleted) VALUES (?,?,?,?,?)`,
		id, f.text("name"), spec, f.text("pos"), f.flag("deleted"))
	return err
}
