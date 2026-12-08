package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"

	"golang.org/x/text/cases"
	"golang.org/x/text/language"
)

type filterSpec struct {
	Due struct {
		Kind string  `json:"kind"`
		Days *uint32 `json:"days"`
	} `json:"due"`
	Lists    []string `json:"list_ids"`
	Tags     []string `json:"tags"`
	Priority string   `json:"min_priority"`
	Status   string   `json:"status"`
	Text     string   `json:"text"`
}

func FilterTasks(ctx context.Context, db *sql.DB, now time.Time, id string) ([]OpenTask, error) {
	tx, err := db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var raw string
	if err := tx.QueryRowContext(ctx, `SELECT spec FROM filters WHERE id=? AND deleted=0`, id).Scan(&raw); err != nil {
		return nil, err
	}
	spec := filterSpec{}
	priorities := []string{"", "low", "medium", "high"}
	priority := 0
	if err := json.Unmarshal([]byte(raw), &spec); err != nil {
		spec = filterSpec{}
	}
	if spec.Priority != "none" {
		priority = slices.Index(priorities, spec.Priority)
	}
	if !slices.Contains([]string{"", "any", "nodate", "overdue", "today", "next"}, spec.Due.Kind) ||
		(spec.Due.Kind == "next" && spec.Due.Days == nil) || priority < 0 ||
		!slices.Contains([]string{"", "open", "done", "wont", "all"}, spec.Status) {
		spec, priority = filterSpec{}, 0
	}
	window, err := taskCompletionWindow(ctx, tx, now)
	if err != nil {
		return nil, err
	}
	args := []any{window[0], window[1], window[2], window[3]}
	arg := func(value any) string {
		args = append(args, value)
		return fmt.Sprintf("?%d", len(args))
	}
	tail := `WHERE t.eff_deleted=0 AND ` + notArchived + ` AND NOT (t.project=1 AND t.eff_parent IS NULL)
		AND (t.log_of IS NULL OR ` + recentCompletion + `)`
	switch spec.Status {
	case "", "open":
		tail += ` AND (t.done IS NULL OR ` + recentCompletion + `)`
	case "done":
		tail += ` AND t.done IS NOT NULL AND t.wont=0`
	case "wont":
		tail += ` AND t.wont=1`
	}
	const date = `substr(` + effectiveDate + `,1,10)`
	const day = "2006-01-02"
	switch spec.Due.Kind {
	case "nodate":
		tail += ` AND ` + effectiveDate + ` IS NULL`
	case "overdue":
		tail += ` AND substr(` + effectiveDue + `,1,10) < ` + arg(now.Format(day))
	case "today":
		tail += ` AND ` + date + ` = ` + arg(now.Format(day))
	case "next":
		tail += ` AND ` + date + ` <= ` + arg(now.AddDate(0, 0, int(min(max(*spec.Due.Days, 1), 3660))-1).Format(day))
	}
	if len(spec.Lists) != 0 {
		marks := make([]string, 0, len(spec.Lists))
		for _, list := range spec.Lists {
			marks = append(marks, arg(list))
		}
		tail += ` AND t.eff_list IN (` + strings.Join(marks, ",") + `)`
	}
	lower := cases.Lower(language.Und)
	for _, tag := range spec.Tags {
		if name := lower.String(strings.TrimLeft(strings.TrimSpace(tag), "#")); name != "" {
			tail += ` AND EXISTS (SELECT 1 FROM task_tags g WHERE g.task_id=t.id AND g.tag=` + arg(name) + `)`
		}
	}
	if priority > 0 {
		tail += ` AND t.priority >= ` + arg(priority)
	}
	tasks, err := queryTasks(ctx, tx, tail+` ORDER BY (t.done IS NOT NULL AND NOT `+recentCompletion+`), `+date+` IS NULL, `+effectiveDate+`, t.priority DESC,t.pos,t.id`, args...)
	if err != nil {
		return nil, err
	}
	words := strings.Fields(lower.String(spec.Text))
	if len(words) == 0 {
		return tasks, nil
	}
	return slices.DeleteFunc(tasks, func(task OpenTask) bool {
		text := lower.String(task.Title + "\n" + task.Notes)
		for _, word := range words {
			if !strings.Contains(text, word) {
				return true
			}
		}
		return false
	}), nil
}
