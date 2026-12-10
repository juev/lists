package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/juev/lists/web/internal/store"
)

var errListName = errors.New("list name is empty")
var errDeleteInbox = errors.New("the inbox cannot be deleted")

func deleteList(ctx context.Context, db *sql.DB, id string, now time.Time) error {
	if id == "inbox" {
		return errDeleteInbox
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	rows, err := tx.QueryContext(ctx, `SELECT id FROM tasks WHERE eff_list=? AND eff_parent IS NULL AND deleted=0 AND purged=0 ORDER BY id`, id)
	if err != nil {
		return err
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var task string
		if err := rows.Scan(&task); err != nil {
			return err
		}
		ids = append(ids, task)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if _, err := writeFieldTx(ctx, tx, "list", id, "deleted", "true", "", now); err != nil {
		return err
	}
	for _, task := range ids {
		if _, err := writeFieldTx(ctx, tx, "task", task, "deleted", "true", "", now); err != nil {
			return err
		}
	}
	// Already trashed roots still fall back to Inbox when their list disappears.
	if _, err := tx.ExecContext(ctx, `UPDATE tasks SET eff_list='inbox' WHERE eff_list=?`, id); err != nil {
		return err
	}
	return tx.Commit()
}

func createList(ctx context.Context, db *sql.DB, name string, now time.Time) (map[string]any, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return nil, errListName
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var last string
	if err := tx.QueryRowContext(ctx, `SELECT coalesce(max(pos),'') FROM lists WHERE id!='inbox'`).Scan(&last); err != nil {
		return nil, err
	}
	id, err := newID(now)
	if err != nil {
		return nil, err
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO lists(id) VALUES(?)`, id); err != nil {
		return nil, err
	}
	for _, field := range [][2]string{{"name", name}, {"pos", taskPosition(last, "")}} {
		value, _ := json.Marshal(field[1])
		if _, err := writeFieldTx(ctx, tx, "list", id, field[0], string(value), "", now); err != nil {
			return nil, err
		}
	}
	list, err := store.List(ctx, tx, id)
	if err != nil {
		return nil, err
	}
	return list, tx.Commit()
}
