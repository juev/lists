package store

import (
	"context"
	"database/sql"
	"strings"

	"golang.org/x/text/cases"
	"golang.org/x/text/language"
)

type SearchTask struct {
	OpenTask
	Found []foundSubtask `json:"found"`
}

type foundSubtask struct {
	ID    string  `json:"id"`
	Title string  `json:"title"`
	Done  *string `json:"done"`
	Wont  bool    `json:"wont"`
}

func SearchTasks(ctx context.Context, db *sql.DB, text string) ([]SearchTask, error) {
	lower := cases.Lower(language.Und)
	needle := lower.String(strings.TrimSpace(text))
	result := []SearchTask{}
	if needle == "" {
		return result, nil
	}
	matches := func(s string) bool { return strings.Contains(lower.String(s), needle) }
	tx, err := db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	rows, err := tx.QueryContext(ctx, `SELECT t.eff_parent,t.id,t.title,t.done,t.wont,t.eff_deleted
		FROM tasks t WHERE t.eff_parent IS NOT NULL AND t.deleted=0 AND t.purged=0 AND t.log_of IS NULL
		AND t.eff_parent NOT IN (SELECT id FROM tasks WHERE project=1 AND eff_parent IS NULL)
		ORDER BY t.pos,t.id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	found := map[string][]foundSubtask{}
	holders := map[string]bool{}
	for rows.Next() {
		var parent string
		var deleted bool
		var sub foundSubtask
		if err := rows.Scan(&parent, &sub.ID, &sub.Title, &sub.Done, &sub.Wont, &deleted); err != nil {
			return nil, err
		}
		if matches(sub.Title) {
			found[parent] = append(found[parent], sub)
			holders[parent] = holders[parent] || !deleted
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	tasks, err := queryTasks(ctx, tx, `WHERE t.eff_deleted=0 AND t.log_of IS NULL
		AND (t.eff_parent IS NULL OR p.id IS NOT NULL)
		ORDER BY t.done IS NOT NULL, `+effectiveDate+` IS NULL, `+effectiveDate+`, t.title`)
	if err != nil {
		return nil, err
	}
	for _, task := range tasks {
		if !holders[task.ID] && !matches(task.Title) && !matches(task.Notes) {
			continue
		}
		subs := found[task.ID]
		if subs == nil || task.Project {
			subs = []foundSubtask{}
		}
		result = append(result, SearchTask{task, subs})
		if len(result) == 200 {
			break
		}
	}
	return result, nil
}
