package store

import (
	"context"
	"crypto/sha1"
	"database/sql"
	"slices"
	"time"
)

func parseTaskDate(value *string) (time.Time, bool) {
	if value == nil || len(*value) < len(dateLayout) {
		return time.Time{}, false
	}
	date, err := time.Parse(dateLayout, (*value)[:len(dateLayout)])
	return date, err == nil
}

func shiftedDate(value *string, days int) *string {
	date, ok := parseTaskDate(value)
	if !ok {
		return nil
	}
	date = date.AddDate(0, 0, days)
	if date.Year() < 0 || date.Year() > 9999 {
		return nil
	}
	text := date.Format(dateLayout) + (*value)[len(dateLayout):]
	return &text
}

func occurrenceID(id, from string) string {
	// UUIDv5 with NAMESPACE_OID keeps independently completed occurrences identical.
	name := []byte("\x6b\xa7\xb8\x12\x9d\xad\x11\xd1\x80\xb4\x00\xc0\x4f\xd4\x30\xc8")
	name = append(name, id+"|"+from...)
	key := sha1.Sum(name)
	key[6] = key[6]&0x0f | 0x50
	key[8] = key[8]&0x3f | 0x80
	return formatUUID([16]byte(key[:16]))
}

func advanceOccurrence(ctx context.Context, tx *sql.Tx, task OpenTask, family []completionRow, from time.Time, next, moment string, wont bool) ([]taskWrite, error) {
	id := occurrenceID(task.ID, from.Format(dateLayout))
	var pos string
	var hadWont bool
	if err := tx.QueryRowContext(ctx, `SELECT pos, EXISTS (SELECT 1 FROM fields f
		WHERE f.kind='task' AND f.id=?2 AND f.field='wont' AND f.value!='null') FROM tasks WHERE id=?1`, task.ID, id).Scan(&pos, &hadWont); err != nil {
		return nil, err
	}
	log := []taskField{{"title", task.Title}, {"list", task.ListID}, {"priority", task.Priority}, {"due", task.Due}, {"start", task.Start}, {"pos", pos}}
	rows, err := tx.QueryContext(ctx, `SELECT tag FROM task_tags WHERE task_id=? ORDER BY tag`, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var tag string
		if err := rows.Scan(&tag); err != nil {
			return nil, err
		}
		if !slices.Contains(task.Tags, tag) {
			log = append(log, taskField{"tag:" + tag, false})
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for _, tag := range task.Tags {
		log = append(log, taskField{"tag:" + tag, true})
	}
	log = append(log, closeFields(moment, wont, hadWont)...)
	log = append(log, taskField{"log_of", task.ID})

	date, err := time.Parse(dateLayout, next)
	if err != nil {
		return nil, err
	}
	days := int((date.Unix() - from.Unix()) / (24 * 60 * 60))
	due, start := shiftedDate(task.Due, days), shiftedDate(task.Start, days)
	var advance []taskField
	if task.Due == nil && task.Start == nil {
		due = &next
	}
	if task.Due != nil || task.Start == nil {
		advance = append(advance, taskField{"due", due})
	}
	if task.Start != nil {
		advance = append(advance, taskField{"start", start})
	}
	if task.Remind != nil {
		advance = append(advance, taskField{"remind", shiftedDate(task.Remind, days)})
	}
	if task.Repeat.Count != nil {
		rule := *task.Repeat
		count := *rule.Count - 1
		rule.Count = &count
		advance = append(advance, taskField{"repeat", rule})
	}
	tasks := []taskWrite{{task.ID, advance}}
	type closedChild struct {
		Done string `json:"done"`
		Wont bool   `json:"wont"`
	}
	closed := map[string]closedChild{}
	for _, child := range family[1:] {
		if child.purged {
			return nil, sql.ErrNoRows
		}
		if child.done.Valid {
			closed[child.id] = closedChild{child.done.String, child.wont}
		}
		tasks = append(tasks, taskWrite{child.id, reopenFields(child.hadWont)})
	}
	log = append(log, taskField{"undo", map[string]any{
		"due": task.Due, "start": task.Start, "remind": task.Remind, "repeat": task.Repeat,
		"next_due": due, "next_start": start, "subtasks": closed,
	}})
	if _, err := tx.ExecContext(ctx, `INSERT INTO tasks(id) VALUES (?) ON CONFLICT(id) DO NOTHING`, id); err != nil {
		return nil, err
	}
	return append(tasks, taskWrite{id, log}), nil
}
