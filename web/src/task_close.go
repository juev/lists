package main

import (
	"context"
	"database/sql"
	"errors"
	"strconv"
	"time"

	"github.com/juev/lists/web/internal/store"
)

var errRepeatCompletion = errors.New("changing a repeated occurrence is not available in the Go server")

func changeTaskCompletion(ctx context.Context, db *sql.DB, id, op string, now time.Time) (store.OpenTask, []taskEdit, error) {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return store.OpenTask{}, nil, err
	}
	defer tx.Rollback()
	reopen := op == "reopen"
	task, err := store.Task(ctx, tx, id)
	if err != nil || (!reopen && task.Done != nil) {
		return task, nil, err
	}
	if (reopen && task.Log) || (!reopen && task.Repeat != nil) {
		return task, nil, errRepeatCompletion
	}
	rows, err := tx.QueryContext(ctx, `WITH RECURSIVE subtree(id) AS (
		SELECT ?1 UNION SELECT t.id FROM tasks t JOIN subtree s ON t.eff_parent=s.id AND NOT ?2
	) SELECT t.id, EXISTS(SELECT 1 FROM fields f WHERE f.kind='task' AND f.id=t.id AND f.field='wont' AND f.value!='null')
	FROM tasks t JOIN subtree s ON t.id=s.id WHERE (?2 OR t.done IS NULL) AND t.purged=0 ORDER BY t.id`, id, reopen)
	if err != nil {
		return task, nil, err
	}
	defer rows.Close()
	type target struct {
		id   string
		wont bool
	}
	var targets []target
	for rows.Next() {
		var row target
		if err := rows.Scan(&row.id, &row.wont); err != nil {
			return task, nil, err
		}
		targets = append(targets, row)
	}
	if err := rows.Err(); err != nil {
		return task, nil, err
	}
	moment := strconv.Quote(now.Format("2006-01-02T15:04"))
	if reopen {
		moment = "null"
	}
	edits := make([]taskEdit, 0, len(targets))
	for _, target := range targets {
		edit, err := writeTaskFieldTx(ctx, tx, target.id, "done", moment, "", now)
		if err != nil {
			return task, nil, err
		}
		edits = append(edits, edit)
		if target.wont || op == "wontDo" {
			wont := "null"
			if op == "wontDo" {
				wont = moment
			}
			edit, err := writeTaskFieldTx(ctx, tx, target.id, "wont", wont, "", now)
			if err != nil {
				return task, nil, err
			}
			edits = append(edits, edit)
		}
	}
	if task, err = store.Task(ctx, tx, id); err != nil {
		return task, nil, err
	}
	return task, edits, tx.Commit()
}

func projectTaskClose(ctx context.Context, tx *sql.Tx, id string) error {
	updated, err := tx.ExecContext(ctx, `WITH state AS (
		SELECT CASE WHEN json_type(d.value)='text' THEN json_extract(d.value,'$') END AS done,
			coalesce(d.stamp,'') AS stamp,
			CASE WHEN json_type(w.value)='text' THEN json_extract(w.value,'$') END AS wont
		FROM tasks t LEFT JOIN fields d ON d.kind='task' AND d.id=t.id AND d.field='done'
		LEFT JOIN fields w ON w.kind='task' AND w.id=t.id AND w.field='wont' WHERE t.id=?
	) UPDATE tasks SET done=s.done,done_stamp=s.stamp,wont=coalesce(s.done=s.wont,0)
	FROM state s WHERE tasks.id=? AND tasks.purged=0`, id, id)
	if err != nil {
		return err
	}
	count, err := updated.RowsAffected()
	if err == nil && count != 1 {
		return sql.ErrNoRows
	}
	return err
}

func undoTaskEdits(ctx context.Context, db *sql.DB, edits []taskEdit, now time.Time) (map[[3]string]string, error) {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	moved := make(map[[3]string]string, len(edits))
	for i := len(edits) - 1; i >= 0; i-- {
		step := edits[i]
		edit, err := writeTaskFieldTx(ctx, tx, step.id, step.field, step.before, step.written, now)
		if errors.Is(err, sql.ErrNoRows) {
			return nil, nil
		}
		if err != nil || edit.written == "" {
			return nil, err
		}
		if step.previousStamp != "" {
			moved[[3]string{step.id, step.field, step.previousStamp}] = edit.written
		}
	}
	return moved, tx.Commit()
}
