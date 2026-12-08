package store

import (
	"context"
	"database/sql"

	"time"
)

// CompleteTask closes a task or advances its recurring occurrence.
func CompleteTask(ctx context.Context, db *sql.DB, id string, wont bool, now time.Time) (OpenTask, error) {
	var result OpenTask
	err := writeUndoTransaction(ctx, db, func(tx *sql.Tx, step *undoStep) error {
		if err := applyTaskWrites(ctx, tx, step, now, func(tx *sql.Tx) ([]taskWrite, error) {
			return prepareTaskClosure(ctx, tx, id, wont, now)
		}); err != nil {
			return err
		}
		var err error
		result, err = ReadTask(ctx, tx, id)
		return err
	})
	return result, err
}

func prepareTaskClosure(ctx context.Context, tx *sql.Tx, id string, wont bool, now time.Time) ([]taskWrite, error) {
	task, err := ReadTask(ctx, tx, id)
	if err != nil {
		return nil, err
	}

	if task.Done != nil {
		return nil, nil
	}
	family, err := loadCompletionFamily(ctx, tx, id)
	if err != nil {
		return nil, err
	}
	moment := now.Format("2006-01-02T15:04")
	if task.Repeat != nil {
		anchor := task.Due
		if anchor == nil {
			anchor = task.Start
		}
		y, m, d := now.Date()
		from := time.Date(y, m, d, 0, 0, 0, 0, time.UTC)
		if date, ok := parseTaskDate(anchor); ok {
			from = date
		}
		if next := task.Repeat.nextOccurrence(from.Format(dateLayout), now); next != "" {
			return advanceOccurrence(ctx, tx, task, family, from, next, moment, wont)
		}
	}
	var tasks []taskWrite
	for _, child := range family {
		if !child.done.Valid {
			tasks = append(tasks, taskWrite{child.id, closeFields(moment, wont, child.hadWont)})
		}
	}
	return tasks, nil
}

type completionRow struct {
	id, stamp             string
	done                  sql.NullString
	wont, hadWont, purged bool
}

func loadCompletionFamily(ctx context.Context, tx *sql.Tx, id string) ([]completionRow, error) {
	rows, err := tx.QueryContext(ctx, `WITH RECURSIVE family(id) AS (
			SELECT ?1 UNION SELECT t.id FROM tasks t JOIN family f ON t.eff_parent=f.id
		) SELECT t.id,t.done,t.done_stamp,t.wont,t.purged,
		EXISTS (SELECT 1 FROM fields f WHERE f.kind='task' AND f.id=t.id AND f.field='wont' AND f.value!='null')
		FROM tasks t JOIN family f ON t.id=f.id ORDER BY t.id!=?1,t.id`, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var tasks []completionRow
	for rows.Next() {
		var task completionRow
		if err := rows.Scan(&task.id, &task.done, &task.stamp, &task.wont, &task.purged, &task.hadWont); err != nil {
			return nil, err
		}
		tasks = append(tasks, task)
	}
	return tasks, rows.Err()
}

func closeFields(moment string, wont, hadWont bool) []taskField {
	fields := []taskField{{"done", moment}}
	if wont {
		return append(fields, taskField{"wont", moment})
	}
	if hadWont {
		return append(fields, taskField{"wont", nil})
	}
	return fields
}
