package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"maps"
	"reflect"
	"slices"
	"time"
)

var ErrOccurrenceCannotReopen = errors.New("a completed occurrence cannot be reopened")

func ReopenTask(ctx context.Context, db *sql.DB, id string, now time.Time) error {
	return writeTasks(ctx, db, now, func(tx *sql.Tx) ([]taskWrite, error) {
		var log, hadWont bool
		if err := tx.QueryRowContext(ctx, `SELECT t.log_of IS NOT NULL,
			EXISTS (SELECT 1 FROM fields WHERE kind='task' AND id=t.id AND field='wont' AND value!='null')
			FROM tasks t WHERE t.id=? AND t.purged=0`, id).Scan(&log, &hadWont); err != nil {
			return nil, err
		}
		if log {
			return undoOccurrence(ctx, tx, id)
		}
		return []taskWrite{{id, reopenFields(hadWont)}}, nil
	})
}

// UndoCloseTask reopens an ordinary closure or restores a recorded occurrence.
func UndoCloseTask(ctx context.Context, db *sql.DB, id string, now time.Time) error {
	return writeTasks(ctx, db, now, func(tx *sql.Tx) ([]taskWrite, error) {
		var done, original sql.NullString
		if err := tx.QueryRowContext(ctx, `SELECT done,log_of FROM tasks WHERE id=? AND purged=0`, id).Scan(&done, &original); err != nil {
			return nil, err
		}
		if original.Valid {
			return undoOccurrence(ctx, tx, id)
		}
		if !done.Valid {
			var logID string
			err := tx.QueryRowContext(ctx, `SELECT t.id FROM tasks t WHERE t.log_of=? AND t.done IS NOT NULL AND t.purged=0
				AND EXISTS (SELECT 1 FROM fields f WHERE f.kind='task' AND f.id=t.id AND f.field='undo' AND f.value LIKE '{%')
				ORDER BY t.done_stamp DESC,t.id LIMIT 1`, id).Scan(&logID)
			if errors.Is(err, sql.ErrNoRows) {
				return nil, nil
			}
			if err != nil {
				return nil, err
			}
			return undoOccurrence(ctx, tx, logID)
		}
		family, err := loadCompletionFamily(ctx, tx, id)
		if err != nil {
			return nil, err
		}
		root := family[0]
		var tasks []taskWrite
		for _, child := range family[1:] {
			if child.done == root.done && stampMoment(child.stamp) == stampMoment(root.stamp) {
				tasks = append(tasks, taskWrite{child.id, reopenFields(child.hadWont)})
			}
		}
		return append(tasks, taskWrite{id, reopenFields(root.hadWont)}), nil
	})
}

func stampMoment(stamp string) string { return stamp[:min(len(stamp), 12)] }

func reopenFields(hadWont bool) []taskField {
	fields := []taskField{{"done", nil}}
	if hadWont {
		fields = append(fields, taskField{"wont", nil})
	}
	return fields
}

func undoOccurrence(ctx context.Context, tx *sql.Tx, id string) ([]taskWrite, error) {
	var done, original, payload sql.NullString
	var hadWont bool
	if err := tx.QueryRowContext(ctx, `SELECT t.done,t.log_of,
		(SELECT value FROM fields WHERE kind='task' AND id=t.id AND field='undo'),
		EXISTS (SELECT 1 FROM fields WHERE kind='task' AND id=t.id AND field='wont' AND value!='null')
		FROM tasks t WHERE t.id=? AND t.purged=0`, id).Scan(&done, &original, &payload, &hadWont); err != nil {
		return nil, err
	}
	if !done.Valid {
		return nil, nil
	}
	var undo map[string]json.RawMessage
	if !original.Valid || json.Unmarshal([]byte(payload.String), &undo) != nil || undo == nil {
		return nil, ErrOccurrenceCannotReopen
	}
	found, err := queryTasks(ctx, tx, `WHERE t.id=? AND t.purged=0`, original.String)
	if err != nil || len(found) == 0 {
		return nil, err
	}
	task := found[0]
	text := func(field string) *string {
		var value *string
		if json.Unmarshal(undo[field], &value) != nil || value == nil || *value == "" {
			return nil
		}
		return value
	}
	equal := func(a, b *string) bool { return a == nil && b == nil || a != nil && b != nil && *a == *b }
	if task.Done != nil || !equal(task.Due, text("next_due")) || !equal(task.Start, text("next_start")) {
		return nil, nil
	}
	fields := []taskField{{"due", text("due")}, {"start", text("start")}, {"remind", text("remind")}}
	var past map[string]any
	if json.Unmarshal(undo["repeat"], &past) == nil && past != nil {
		var current repeat
		if json.Unmarshal(undo["repeat"], &current) != nil || !reflect.DeepEqual(task.Repeat, &current) {
			fields = append(fields, taskField{"repeat", undo["repeat"]})
		}
	}
	tasks := []taskWrite{{id, reopenFields(hadWont)}, {task.ID, fields}}
	var closed map[string]struct {
		Done *string `json:"done"`
		Wont bool    `json:"wont"`
	}
	if json.Unmarshal(undo["subtasks"], &closed) == nil {
		for _, sub := range slices.Sorted(maps.Keys(closed)) {
			state := closed[sub]
			if state.Done == nil {
				continue
			}
			if _, err := tx.ExecContext(ctx, `INSERT INTO tasks(id) VALUES (?) ON CONFLICT(id) DO NOTHING`, sub); err != nil {
				return nil, err
			}
			var wasWont bool
			if err := tx.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM fields WHERE kind='task' AND id=? AND field='wont' AND value!='null')`, sub).Scan(&wasWont); err != nil {
				return nil, err
			}
			tasks = append(tasks, taskWrite{sub, closeFields(*state.Done, state.Wont, wasWont)})
		}
	}
	return tasks, nil
}
