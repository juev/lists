package main

import (
	"context"
	"database/sql"
	"errors"
	"strconv"
	"time"

	"github.com/juev/lists/web/internal/store"
)

var errOccurrenceUndo = errors.New("a completed occurrence cannot be reopened")

func changeTaskCompletion(ctx context.Context, db *sql.DB, id, op string, now time.Time) (store.OpenTask, []taskEdit, error) {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return store.OpenTask{}, nil, err
	}
	defer tx.Rollback()
	task, edits, err := changeTaskCompletionTx(ctx, tx, id, op, now)
	if err == nil && len(edits) != 0 {
		err = tx.Commit()
	}
	return task, edits, err
}

func changeTaskCompletionTx(ctx context.Context, tx *sql.Tx, id, op string, now time.Time) (store.OpenTask, []taskEdit, error) {
	undoClose := op == "undoClose"
	reopen := op == "reopen" || undoClose
	task, err := store.Task(ctx, tx, id)
	if err != nil || (!reopen && task.Done != nil) {
		return task, nil, err
	}
	if reopen && task.Log || undoClose && task.Done == nil {
		record := task
		if !task.Log {
			var latest string
			err := tx.QueryRowContext(ctx, `SELECT t.id FROM tasks t JOIN fields f
				ON f.kind='task' AND f.id=t.id AND f.field='undo' AND f.value LIKE '{%'
				WHERE t.log_of=? AND t.done IS NOT NULL AND t.purged=0 ORDER BY t.done_stamp DESC,t.id LIMIT 1`, id).Scan(&latest)
			if errors.Is(err, sql.ErrNoRows) {
				return task, nil, nil
			}
			if err != nil {
				return task, nil, err
			}
			record, err = store.Task(ctx, tx, latest)
			if err != nil {
				return task, nil, err
			}
		}
		edits, err := reopenOccurrence(ctx, tx, record, now)
		return task, edits, err
	}
	if !reopen && task.Repeat != nil {
		y, m, d := now.Date()
		today := time.Date(y, m, d, 0, 0, 0, 0, time.UTC)
		from := today
		if text := task.Due; text != nil || task.Start != nil {
			if text == nil {
				text = task.Start
			}
			if date, ok := splitOccurrenceDate(*text); ok {
				from = date
			}
		}
		if next, ok := nextOccurrence(*task.Repeat, from, today); ok {
			edits, err := advanceOccurrence(ctx, tx, task, from, next, op == "wontDo", now)
			if err != nil {
				return task, nil, err
			}
			task, err := store.Task(ctx, tx, id)
			if err != nil {
				return task, nil, err
			}
			return task, edits, nil
		}
	}

	rows, err := tx.QueryContext(ctx, `WITH RECURSIVE subtree(id) AS (
		SELECT ?1 UNION SELECT t.id FROM tasks t JOIN subtree s ON t.eff_parent=s.id AND (?3 OR NOT ?2)
	) SELECT t.id, EXISTS(SELECT 1 FROM fields f WHERE f.kind='task' AND f.id=t.id AND f.field='wont' AND f.value!='null')
	FROM tasks t JOIN subtree s ON t.id=s.id JOIN tasks root ON root.id=?1
	WHERE t.purged=0 AND (NOT ?2 AND t.done IS NULL OR ?2 AND (NOT ?3 OR
		(t.done=root.done AND substr(t.done_stamp,1,12)=substr(root.done_stamp,1,12)))) ORDER BY t.id`, id, reopen, undoClose)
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
		edit, err := writeFieldTx(ctx, tx, "task", target.id, "done", moment, "", now)
		if err != nil {
			return task, nil, err
		}
		edits = append(edits, edit)
		if target.wont || op == "wontDo" {
			wont := "null"
			if op == "wontDo" {
				wont = moment
			}
			edit, err := writeFieldTx(ctx, tx, "task", target.id, "wont", wont, "", now)
			if err != nil {
				return task, nil, err
			}
			edits = append(edits, edit)
		}
	}
	if task, err = store.Task(ctx, tx, id); err != nil {
		return task, nil, err
	}
	return task, edits, nil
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
		if step.keepOnUndo {
			var current bool
			if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM fields WHERE kind=? AND id=? AND field=? AND stamp=?)`, step.kind, step.id, step.field, step.written).Scan(&current); err != nil || !current {
				return nil, err
			}
			if step.deleteOnUndo {
				if _, err := writeFieldTx(ctx, tx, step.kind, step.id, "deleted", "true", "", now); err != nil {
					return nil, err
				}
			}
			continue
		}
		edit, err := writeFieldTx(ctx, tx, step.kind, step.id, step.field, step.before, step.written, now)
		if errors.Is(err, sql.ErrNoRows) || errors.Is(err, errNestedProject) || errors.Is(err, errProjectHasTasks) || errors.Is(err, errMoveCycle) {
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
