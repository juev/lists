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

func renameList(ctx context.Context, db *sql.DB, id, name string, now time.Time) error {
	name = strings.TrimSpace(name)
	if name == "" {
		return errListName
	}
	value, _ := json.Marshal(name)
	_, err := writeField(ctx, db, "list", id, "name", string(value), "", now)
	return err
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
