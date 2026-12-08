package store

import (
	"cmp"
	"context"
	"database/sql"
	"encoding/json"
	"slices"
	"time"
)

type TodayTask struct {
	OpenTask
	Group string `json:"todayGroup"`
}

func TodayTasks(ctx context.Context, db *sql.DB, now time.Time) ([]TodayTask, error) {
	tx, err := db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	tasks, _, err := TodayTasksTx(ctx, tx, now)
	return tasks, err
}

func TodayTasksTx(ctx context.Context, tx *sql.Tx, now time.Time) ([]TodayTask, string, error) {
	var raw string
	if err := tx.QueryRowContext(ctx, `SELECT coalesce((SELECT value FROM fields WHERE kind='list' AND id='inbox' AND field='today_sort'), '')`).Scan(&raw); err != nil {
		return nil, "", err
	}
	var mode string
	_ = json.Unmarshal([]byte(raw), &mode)
	order := effectiveDate + `, t.priority DESC`
	switch mode {
	case "start":
		order = effectiveStart + ` IS NULL, ` + effectiveStart + `, ` + order
	case "priority":
		order = `t.priority DESC, ` + effectiveDate
	case "title":
		return nil, mode, ErrTitleSort
	}
	window, err := taskCompletionWindow(ctx, tx, now)
	if err != nil {
		return nil, mode, err
	}
	date := now.Format("2006-01-02")
	rows, err := queryTasks(ctx, tx, `WHERE t.eff_deleted=0 AND `+notArchived+`
		AND NOT (t.project=1 AND t.eff_parent IS NULL)
		AND (t.log_of IS NULL OR `+recentCompletion+`) AND (t.done IS NULL OR `+recentCompletion+`)
		AND substr(`+effectiveDate+`,1,10) <= ?5
		AND (`+effectiveStart+` IS NULL OR substr(`+effectiveStart+`,1,10) <= ?5)
		ORDER BY `+order+`, t.pos, t.id`, window[0], window[1], window[2], window[3], date)
	if err != nil {
		return nil, mode, err
	}
	overdue := []TodayTask{}
	current := []TodayTask{}
	for _, row := range rows {
		if due := row.EffectiveDue; due != nil && len(*due) >= len(date) && (*due)[:len(date)] < date {
			overdue = append(overdue, TodayTask{row, "overdue"})
		} else {
			current = append(current, TodayTask{row, "current"})
		}
	}
	if mode == "manual" {
		if err := applyTodayRanks(ctx, tx, "today_order_overdue", overdue); err != nil {
			return nil, mode, err
		}
		if err := applyTodayRanks(ctx, tx, "today_order_current", current); err != nil {
			return nil, mode, err
		}
	}
	return append(overdue, current...), mode, nil
}

func applyTodayRanks(ctx context.Context, tx *sql.Tx, field string, tasks []TodayTask) error {
	var raw string
	if err := tx.QueryRowContext(ctx, `SELECT coalesce((SELECT value FROM fields WHERE kind='list' AND id='inbox' AND field=?), '')`, field).Scan(&raw); err != nil {
		return err
	}
	var order []any
	if json.Unmarshal([]byte(raw), &order) != nil || len(order) == 0 {
		return nil
	}
	ranks := make(map[string]int, len(order))
	for i, value := range order {
		if id, ok := value.(string); ok {
			ranks[id] = i
		}
	}
	for _, task := range tasks {
		if _, ranked := ranks[task.ID]; ranked || !task.Log {
			continue
		}
		var original sql.NullString
		if err := tx.QueryRowContext(ctx, `SELECT log_of FROM tasks WHERE id=?`, task.ID).Scan(&original); err != nil {
			return err
		}
		if rank, ok := ranks[original.String]; original.Valid && ok {
			ranks[task.ID] = rank
		}
	}
	rank := func(id string) int {
		if i, ok := ranks[id]; ok {
			return i
		}
		return len(order)
	}
	slices.SortStableFunc(tasks, func(a, b TodayTask) int { return cmp.Compare(rank(a.ID), rank(b.ID)) })
	return nil
}
