package store

import (
	"context"
	"database/sql"
	"errors"
	"time"
)

// CompleteTask closes a non-recurring task and its still-open descendants.
func CompleteTask(ctx context.Context, db *sql.DB, id string, wont bool, now time.Time) error {
	return writeTasks(ctx, db, now, func(tx *sql.Tx) ([]taskWrite, error) {
		var done, rule sql.NullString
		if err := tx.QueryRowContext(ctx, `SELECT done,repeat FROM tasks WHERE id=? AND purged=0`, id).Scan(&done, &rule); err != nil {
			return nil, err
		}
		if done.Valid {
			return nil, nil
		}
		// shortcut: refuse recurring tasks until the next occurrence and its undo record can be written together.
		if rule.Valid {
			return nil, errors.New("recurring tasks are not supported by this writer")
		}
		rows, err := tx.QueryContext(ctx, `WITH RECURSIVE family(id) AS (
			SELECT ?1 UNION SELECT t.id FROM tasks t JOIN family f ON t.eff_parent=f.id
		) SELECT t.id, EXISTS (SELECT 1 FROM fields f WHERE f.kind='task' AND f.id=t.id AND f.field='wont' AND f.value!='null')
		FROM tasks t JOIN family f ON t.id=f.id WHERE t.done IS NULL ORDER BY t.id!=?1,t.id`, id)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		moment := now.Format("2006-01-02T15:04")
		var tasks []taskWrite
		for rows.Next() {
			var taskID string
			var hadWont bool
			if err := rows.Scan(&taskID, &hadWont); err != nil {
				return nil, err
			}
			fields := []taskField{{"done", moment}}
			if wont {
				fields = append(fields, taskField{"wont", moment})
			} else if hadWont {
				fields = append(fields, taskField{"wont", nil})
			}
			tasks = append(tasks, taskWrite{taskID, fields})
		}
		return tasks, rows.Err()
	})
}
