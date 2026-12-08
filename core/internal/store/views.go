package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"slices"
	"strings"
	"time"
)

const (
	inActiveView   = `t.eff_deleted=0 AND (t.log_of IS NULL OR ` + recentCompletion + `) AND (t.done IS NULL OR ` + recentCompletion + `)`
	activeView     = `t.eff_deleted=0 AND (t.log_of IS NULL OR ` + recentCompletion + `)`
	topRecords     = `(t.log_of IS NULL OR NOT EXISTS(SELECT 1 FROM tasks o WHERE o.id=t.log_of AND o.eff_parent IS NOT NULL))`
	settledTask    = `(t.done IS NOT NULL AND NOT ` + recentCompletion + `)`
	todayCondition = `substr(` + effectiveDate + `,1,10)<=:today AND (` + effectiveStart + ` IS NULL OR substr(` + effectiveStart + `,1,10)<=:today)`
)

func ListTasks(ctx context.Context, db *sql.DB, now time.Time, id string) ([]OpenTask, error) {
	tx, err := db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var sort string
	var showDone bool
	if err := tx.QueryRowContext(ctx, `SELECT sort,show_done FROM lists WHERE id=? AND deleted=0`, id).Scan(&sort, &showDone); err != nil {
		return nil, err
	}
	order := ""
	switch sort {
	case "due":
		order = "coalesce(t.due,t.start) IS NULL, coalesce(t.due,t.start), "
	case "start":
		order = "t.start IS NULL, t.start, "
	case "priority":
		order = "t.priority DESC, "
	case "title":
		order = "t.title COLLATE lists_title, "
	}
	window, err := taskCompletionWindow(ctx, tx, now)
	if err != nil {
		return nil, err
	}
	return queryTasks(ctx, tx, `WHERE `+activeView+` AND `+topRecords+` AND t.eff_list=?5 AND t.eff_parent IS NULL AND t.project=0 AND (?6 OR t.done IS NULL OR `+recentCompletion+`)
 ORDER BY `+settledTask+`, `+order+`t.pos,t.id`, window[0], window[1], window[2], window[3], id, showDone)
}

func TagTasks(ctx context.Context, db *sql.DB, now time.Time, name string) ([]OpenTask, error) {
	return queryActiveTasks(ctx, db, now, `WHERE `+inActiveView+` AND `+notArchived+` AND NOT(t.project=1 AND t.eff_parent IS NULL)
 AND EXISTS(SELECT 1 FROM task_tags g WHERE g.task_id=t.id AND g.tag=?5)
 ORDER BY t.priority DESC, `+effectiveDate+` IS NULL, `+effectiveDate+`,t.pos,t.id`, cleanTag(name))
}

func TodayTasks(ctx context.Context, db *sql.DB, now time.Time) ([]OpenTask, error) {
	tx, err := db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var raw, sort string
	if err := tx.QueryRowContext(ctx, `SELECT coalesce((SELECT value FROM fields WHERE kind='list' AND id='inbox' AND field='today_sort'),'')`).Scan(&raw); err != nil {
		return nil, err
	}
	_ = json.Unmarshal([]byte(raw), &sort)
	order := effectiveDate + `, t.priority DESC`
	switch sort {
	case "priority":
		order = `t.priority DESC, ` + effectiveDate
	case "start":
		order = effectiveStart + ` IS NULL, ` + effectiveStart + `, ` + order
	case "title":
		order = `t.title COLLATE lists_title, ` + order
	}
	window, err := taskCompletionWindow(ctx, tx, now)
	if err != nil {
		return nil, err
	}
	today := now.Format(dateLayout)
	tasks, err := queryTasks(ctx, tx, `WHERE `+inActiveView+` AND `+notArchived+` AND NOT(t.project=1 AND t.eff_parent IS NULL) AND `+todayCondition+` ORDER BY `+order+`,t.pos,t.id`, window[0], window[1], window[2], window[3], today)
	if err != nil {
		return nil, err
	}
	overdue, current := []OpenTask{}, []OpenTask{}
	for _, t := range tasks {
		if t.EffectiveDue != nil && len(*t.EffectiveDue) >= 10 && (*t.EffectiveDue)[:10] < today {
			t.TodayGroup = "overdue"
			overdue = append(overdue, t)
		} else {
			t.TodayGroup = "current"
			current = append(current, t)
		}
	}
	if sort == "manual" {
		if err := applyTodayOrder(ctx, tx, "overdue", overdue); err != nil {
			return nil, err
		}
		if err := applyTodayOrder(ctx, tx, "current", current); err != nil {
			return nil, err
		}
	}
	return append(overdue, current...), nil
}

func applyTodayOrder(ctx context.Context, tx *sql.Tx, group string, tasks []OpenTask) error {
	var raw string
	if err := tx.QueryRowContext(ctx, `SELECT coalesce((SELECT value FROM fields WHERE kind='list' AND id='inbox' AND field=?),'[]')`, "today_order_"+group).Scan(&raw); err != nil {
		return err
	}
	var order []any
	if json.Unmarshal([]byte(raw), &order) != nil || len(order) == 0 {
		return nil
	}
	ranks := map[string]int{}
	for i, id := range order {
		if key, ok := id.(string); ok {
			ranks[key] = i + 1
		}
	}
	for _, t := range tasks {
		if !t.Log || ranks[t.ID] != 0 {
			continue
		}
		var original string
		if err := tx.QueryRowContext(ctx, `SELECT log_of FROM tasks WHERE id=?`, t.ID).Scan(&original); err != nil {
			return err
		}
		ranks[t.ID] = ranks[original]
	}
	slices.SortStableFunc(tasks, func(a, b OpenTask) int {
		rank := func(id string) int {
			if n := ranks[id]; n != 0 {
				return n
			}
			return len(order) + 1
		}
		return rank(a.ID) - rank(b.ID)
	})
	return nil
}

type FoundTask struct {
	ID    string  `json:"id"`
	Title string  `json:"title"`
	Done  *string `json:"done"`
	Wont  bool    `json:"wont"`
}

func SearchTasks(ctx context.Context, db *sql.DB, text string) ([]OpenTask, error) {
	needle := strings.ToLower(strings.TrimSpace(text))
	result := []OpenTask{}
	if needle == "" {
		return result, nil
	}
	tx, err := db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	rows, err := tx.QueryContext(ctx, `SELECT id FROM tasks WHERE project=1 AND eff_parent IS NULL`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	projects := map[string]bool{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		projects[id] = true
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	tasks, err := queryTasks(ctx, tx, `WHERE t.eff_deleted=0 AND t.log_of IS NULL ORDER BY t.done IS NOT NULL, `+effectiveDate+` IS NULL, `+effectiveDate+`,t.title`)
	if err != nil {
		return nil, err
	}
	subtask := func(t OpenTask) bool { return t.ParentID != nil && !projects[*t.ParentID] }
	match := func(s string) bool { return strings.Contains(strings.ToLower(s), needle) }
	holders := map[string]bool{}
	for _, t := range tasks {
		if subtask(t) && match(t.Title) {
			holders[*t.ParentID] = true
		}
	}
	for _, t := range tasks {
		if subtask(t) || (!holders[t.ID] && !match(t.Title) && !match(t.Notes)) {
			continue
		}
		found := []FoundTask{}
		if !t.Project {
			children, err := queryTasks(ctx, tx, `WHERE t.eff_parent=? AND t.deleted=0 AND t.purged=0 AND t.log_of IS NULL ORDER BY t.pos,t.id`, t.ID)
			if err != nil {
				return nil, err
			}
			for _, c := range children {
				if match(c.Title) {
					found = append(found, FoundTask{c.ID, c.Title, c.Done, c.Wont})
				}
			}
		}
		t.Found = found
		result = append(result, t)
		if len(result) == 200 {
			break
		}
	}
	return result, nil
}
