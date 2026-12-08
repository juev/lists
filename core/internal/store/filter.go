package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"
)

func FilterTasks(ctx context.Context, db *sql.DB, now time.Time, id string) ([]OpenTask, error) {
	tx, err := db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var raw string
	if err := tx.QueryRowContext(ctx, `SELECT spec FROM filters WHERE id=? AND deleted=0`, id).Scan(&raw); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, fmt.Errorf("filter not found: %w", err)
		}
		return nil, err
	}
	window, err := taskCompletionWindow(ctx, tx, now)
	if err != nil {
		return nil, err
	}
	return filterTasks(ctx, tx, now, window, decodeFilter(raw))
}

func filterTasks(ctx context.Context, tx *sql.Tx, now time.Time, window [4]string, f filterSpec) ([]OpenTask, error) {
	args := []any{window[0], window[1], window[2], window[3]}
	query := `WHERE t.eff_deleted=0 AND (t.log_of IS NULL OR ` + recentCompletion + `) AND ` + notArchived +
		` AND NOT (t.project=1 AND t.eff_parent IS NULL)`
	switch f.Status {
	case "open":
		query += ` AND (t.done IS NULL OR ` + recentCompletion + `)`
	case "done":
		query += ` AND t.done IS NOT NULL AND t.wont=0`
	case "wont":
		query += ` AND t.wont=1`
	}
	const date = `substr(` + effectiveDate + `,1,10)`
	switch f.Due.Kind {
	case "nodate":
		query += ` AND ` + effectiveDate + ` IS NULL`
	case "overdue":
		query += ` AND substr(` + effectiveDue + `,1,10) < ?`
		args = append(args, now.Format(dateLayout))
	case "today":
		query += ` AND ` + date + ` = ?`
		args = append(args, now.Format(dateLayout))
	case "next":
		last := now.AddDate(0, 0, int(min(3660, max(1, *f.Due.Days)))-1)
		query += ` AND ` + date + ` <= ?`
		args = append(args, last.Format(dateLayout))
	}
	if len(f.ListIDs) > 0 {
		query += ` AND t.eff_list IN (?` + strings.Repeat(",?", len(f.ListIDs)-1) + `)`
		for _, id := range f.ListIDs {
			args = append(args, id)
		}
	}
	for _, tag := range f.Tags {
		tag = cleanTag(tag)
		if tag != "" {
			query += ` AND EXISTS (SELECT 1 FROM task_tags g WHERE g.task_id=t.id AND g.tag=?)`
			args = append(args, tag)
		}
	}
	for level := int64(1); level <= 3; level++ {
		if f.MinPriority == priorityName(level) {
			query += ` AND t.priority >= ?`
			args = append(args, level)
			break
		}
	}
	query += ` ORDER BY (t.done IS NOT NULL AND NOT ` + recentCompletion + `), ` + date + ` IS NULL, ` + effectiveDate + `, t.priority DESC,t.pos,t.id`
	tasks, err := queryTasks(ctx, tx, query, args...)
	if err != nil {
		return nil, err
	}
	words := strings.Fields(strings.ToLower(f.Text))
	if len(words) != 0 {
		tasks = slices.DeleteFunc(tasks, func(task OpenTask) bool {
			hay := strings.ToLower(task.Title + "\n" + task.Notes)
			return slices.ContainsFunc(words, func(word string) bool { return !strings.Contains(hay, word) })
		})
	}
	return tasks, nil
}
