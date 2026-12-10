package main

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"time"

	"github.com/juev/lists/web/internal/store"
)

func createFilter(ctx context.Context, db *sql.DB, name string, spec []byte, now time.Time) (string, error) {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	id, err := newID(now)
	if err != nil {
		return "", err
	}
	var last string
	if err := tx.QueryRowContext(ctx, `SELECT coalesce(max(pos),'') FROM filters`).Scan(&last); err != nil {
		return "", err
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO filters(id) VALUES(?)`, id); err != nil {
		return "", err
	}
	for _, field := range [][2]string{{"name", jsonString(name)}, {"spec", string(spec)}, {"pos", jsonString(taskPosition(last, ""))}} {
		if _, err := writeFieldTx(ctx, tx, "filter", id, field[0], field[1], "", now); err != nil {
			return "", err
		}
	}
	return id, tx.Commit()
}

func updateFilter(ctx context.Context, db *sql.DB, id, name string, spec []byte, now time.Time) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var oldName, oldSpec string
	if err := tx.QueryRowContext(ctx, `SELECT name,spec FROM filters WHERE id=? AND deleted=0`, id).Scan(&oldName, &oldSpec); err != nil {
		return err
	}
	if oldName != name {
		if _, err := writeFieldTx(ctx, tx, "filter", id, "name", jsonString(name), "", now); err != nil {
			return err
		}
	}
	if previous, err := store.NormalizeFilter(json.RawMessage(oldSpec)); err != nil || !bytes.Equal(previous, spec) {
		if _, err := writeFieldTx(ctx, tx, "filter", id, "spec", string(spec), "", now); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func jsonString(text string) string {
	raw, _ := json.Marshal(text)
	return string(raw)
}
