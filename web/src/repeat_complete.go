package main

import (
	"context"
	"crypto/sha1"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"
	"time"

	"github.com/juev/lists/web/internal/store"
)

func splitOccurrenceDate(text string) (time.Time, bool) {
	if len(text) < 10 || strings.ContainsRune(text[:10], 'T') {
		return time.Time{}, false
	}
	return parseTaskMoment(text[:10])
}

func shiftOccurrenceDate(text *string, days int) *string {
	if text == nil {
		return nil
	}
	date, ok := splitOccurrenceDate(*text)
	if !ok {
		return nil
	}
	date = date.AddDate(0, 0, days)
	if date.Year() < -9999 || date.Year() > 9999 {
		return nil
	}
	shifted := date.Format(time.DateOnly) + (*text)[10:]
	return &shifted
}

func occurrenceID(id string, date time.Time) string {
	// UUIDv5 with the OID namespace keeps offline completions on the same record.
	namespace := []byte{0x6b, 0xa7, 0xb8, 0x12, 0x9d, 0xad, 0x11, 0xd1, 0x80, 0xb4, 0x00, 0xc0, 0x4f, 0xd4, 0x30, 0xc8}
	sum := sha1.Sum(append(namespace, id+"|"+date.Format(time.DateOnly)...))
	sum[6] = sum[6]&0x0f | 0x50
	sum[8] = sum[8]&0x3f | 0x80
	s := hex.EncodeToString(sum[:16])
	return s[:8] + "-" + s[8:12] + "-" + s[12:16] + "-" + s[16:20] + "-" + s[20:]
}

func advanceOccurrence(ctx context.Context, tx *sql.Tx, task store.OpenTask, from, next time.Time, wont bool, now time.Time) ([]taskEdit, error) {
	id, record := task.ID, occurrenceID(task.ID, from)
	var pos string
	if err := tx.QueryRowContext(ctx, `SELECT pos FROM tasks WHERE id=?`, id).Scan(&pos); err != nil {
		return nil, err
	}
	var owner sql.NullString
	var purged bool
	err := tx.QueryRowContext(ctx, `SELECT log_of,purged FROM tasks WHERE id=?`, record).Scan(&owner, &purged)
	created := errors.Is(err, sql.ErrNoRows)
	if created {
		_, err = tx.ExecContext(ctx, `INSERT INTO tasks(id) VALUES (?)`, record)
	} else if err == nil && (owner.String != id || purged) {
		return nil, errors.New("unavailable occurrence record")
	}
	if err != nil {
		return nil, err
	}
	var edits []taskEdit
	write := func(target, field string, v any) error {
		value, err := json.Marshal(v)
		if err != nil {
			return err
		}
		edit, err := writeTaskFieldTx(ctx, tx, target, field, string(value), "", now)
		if err != nil {
			return fmt.Errorf("write occurrence %s: %w", field, err)
		}
		edit.keepOnUndo = created && target == record && field != "done" && field != "wont"
		edits = append(edits, edit)
		return nil
	}
	for _, f := range []struct {
		key   string
		value any
	}{
		{"title", task.Title}, {"list", task.ListID}, {"priority", task.Priority}, {"due", task.Due},
		{"start", task.Start}, {"pos", pos}, {"log_of", id}, {"done", now.Format("2006-01-02T15:04")},
	} {
		if err := write(record, f.key, f.value); err != nil {
			return nil, err
		}
	}
	if wont {
		if err := write(record, "wont", now.Format("2006-01-02T15:04")); err != nil {
			return nil, err
		}
	} else if !created {
		if err := write(record, "wont", nil); err != nil {
			return nil, err
		}
	}
	old, err := tx.QueryContext(ctx, `SELECT tag FROM task_tags WHERE task_id=? ORDER BY tag`, record)
	if err != nil {
		return nil, err
	}
	defer old.Close()
	tags := make(map[string]bool, len(task.Tags))
	for old.Next() {
		var tag string
		if err := old.Scan(&tag); err != nil {
			return nil, err
		}
		tags[tag] = false
	}
	if err := old.Err(); err != nil {
		return nil, err
	}
	for _, tag := range task.Tags {
		tags[tag] = true
	}
	for _, tag := range slices.Sorted(maps.Keys(tags)) {
		if err := write(record, "tag:"+tag, tags[tag]); err != nil {
			return nil, err
		}
	}
	days := int((next.Unix() - from.Unix()) / 86400)
	due, start := shiftOccurrenceDate(task.Due, days), shiftOccurrenceDate(task.Start, days)
	if task.Due == nil && task.Start == nil {
		text := next.Format(time.DateOnly)
		due = &text
	}
	for _, f := range []struct {
		key           string
		before, after *string
	}{
		{"due", task.Due, due}, {"start", task.Start, start}, {"remind", task.Remind, shiftOccurrenceDate(task.Remind, days)},
	} {
		if f.before != nil || f.after != nil {
			if err := write(id, f.key, f.after); err != nil {
				return nil, err
			}
		}
	}
	if task.Repeat.Count != nil {
		rule := *task.Repeat
		left := *rule.Count - 1
		rule.Count = &left
		if err := write(id, "repeat", rule); err != nil {
			return nil, err
		}
	}
	rows, err := tx.QueryContext(ctx, `WITH RECURSIVE subtree(id) AS (
		SELECT id FROM tasks WHERE eff_parent=? UNION SELECT t.id FROM tasks t JOIN subtree s ON t.eff_parent=s.id
	) SELECT t.id,t.done,t.wont, EXISTS(SELECT 1 FROM fields f WHERE f.kind='task' AND f.id=t.id AND f.field='wont' AND f.value!='null')
	FROM tasks t JOIN subtree s ON s.id=t.id WHERE t.purged=0 ORDER BY t.id`, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	closed := map[string]any{}
	var subs []struct {
		id      string
		hasWont bool
	}
	for rows.Next() {
		var sub struct {
			id      string
			hasWont bool
		}
		var done sql.NullString
		var wont bool
		if err := rows.Scan(&sub.id, &done, &wont, &sub.hasWont); err != nil {
			return nil, err
		}
		if done.Valid {
			closed[sub.id] = map[string]any{"done": done.String, "wont": wont}
		}
		subs = append(subs, sub)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for _, sub := range subs {
		if err := write(sub.id, "done", nil); err != nil {
			return nil, err
		}
		if sub.hasWont {
			if err := write(sub.id, "wont", nil); err != nil {
				return nil, err
			}
		}
	}
	if err := write(record, "undo", map[string]any{"due": task.Due, "start": task.Start, "remind": task.Remind,
		"repeat": task.Repeat, "next_due": due, "next_start": start, "subtasks": closed}); err != nil {
		return nil, err
	}
	return edits, nil
}
