package main

import (
	"context"
	"database/sql"
	"time"
)

func purgeTasks(ctx context.Context, db *sql.DB, now time.Time, predicate string, args ...any) (int, error) {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()
	rows, err := tx.QueryContext(ctx, `SELECT t.id FROM tasks t WHERE `+predicate+` ORDER BY t.id`, args...)
	if err != nil {
		return 0, err
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return 0, err
		}
		ids = append(ids, id)
	}
	if err := rows.Err(); err != nil {
		return 0, err
	}
	for _, id := range ids {
		if _, err := writeFieldTx(ctx, tx, "task", id, "purged", "true", "", now); err != nil {
			return 0, err
		}
	}
	return len(ids), tx.Commit()
}
