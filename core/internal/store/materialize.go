package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"unicode/utf8"
)

type storedField struct {
	value, stamp string
}

type storedFields map[string]storedField

func loadFields(ctx context.Context, tx *sql.Tx, kind, id string) (storedFields, error) {
	rows, err := tx.QueryContext(ctx, `SELECT field,value,stamp FROM fields WHERE kind=? AND id=?`, kind, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	fields := storedFields{}
	for rows.Next() {
		var name string
		var field storedField
		if err := rows.Scan(&name, &field.value, &field.stamp); err != nil {
			return nil, err
		}
		fields[name] = field
	}
	return fields, rows.Err()
}

func (fields storedFields) text(name string) string {
	var value string
	if json.Unmarshal([]byte(fields[name].value), &value) != nil {
		return ""
	}
	return value
}

func (fields storedFields) flag(name string) bool {
	return strings.TrimSpace(fields[name].value) == "true"
}

func (fields storedFields) integer(name string) int64 {
	var value int64
	if json.Unmarshal([]byte(fields[name].value), &value) != nil {
		return 0
	}
	return value
}

func (fields storedFields) object(name string) string {
	if s := strings.TrimSpace(fields[name].value); strings.HasPrefix(s, "{") && json.Valid([]byte(s)) {
		return s
	}
	return ""
}

// materializeTask refreshes an existing task's stored projection, not its effective tree.
func materializeTask(ctx context.Context, tx *sql.Tx, id string) error {
	fields, err := loadFields(ctx, tx, "task", id)
	if err != nil {
		return err
	}
	text, flag := fields.text, fields.flag
	optional := func(name string) any {
		if s := text(name); s != "" {
			return s
		}
		return nil
	}

	list := text("list")
	if list == "" {
		list = "inbox"
	}
	var repeat any
	if s := fields.object("repeat"); s != "" {
		repeat = s
	}
	done := text("done")
	res, err := tx.ExecContext(ctx, `UPDATE tasks SET list_id=?,parent_id=?,parent_stamp=?,title=?,notes=?,start=?,due=?,
		priority=?,repeat=?,remind=?,pos=?,done=?,deleted=?,purged=?,log_of=?,project=?,done_stamp=?,wont=? WHERE id=?`,
		list, optional("parent"), fields["parent"].stamp, text("title"), text("notes"), optional("start"), optional("due"),
		min(3, max(0, fields.integer("priority"))), repeat, optional("remind"), text("pos"), optional("done"), flag("deleted"), flag("purged"),
		optional("log_of"), flag("project"), fields["done"].stamp, done != "" && done == text("wont"), id)
	if err != nil {
		return err
	}
	if n, err := res.RowsAffected(); err != nil {
		return err
	} else if n != 1 {
		return errors.New("task projection was not updated")
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM task_tags WHERE task_id=?`, id); err != nil {
		return err
	}
	for field := range fields {
		if tag, ok := strings.CutPrefix(field, "tag:"); ok && tag != "" && len(field) <= 200 && utf8.ValidString(tag) && flag(field) {
			if _, err := tx.ExecContext(ctx, `INSERT INTO task_tags (task_id,tag) VALUES (?,?)`, id, tag); err != nil {
				return err
			}
		}
	}
	return nil
}
