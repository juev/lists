package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"time"

	"github.com/juev/lists/web/internal/store"
)

var errTodayManual = errors.New("Today must be sorted manually")
var errTodayMoved = errors.New("the moved tasks must be in the same Today group")
var errTodayDestination = errors.New("the destination must be in the same Today group")

func moveTodayTasks(ctx context.Context, db *sql.DB, group string, ids []string, after *string, now time.Time) (taskEdit, error) {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return taskEdit{}, err
	}
	defer tx.Rollback()
	tasks, mode, err := store.TodayTasksTx(ctx, tx, now)
	if errors.Is(err, store.ErrTitleSort) || err == nil && mode != "manual" {
		return taskEdit{}, errTodayManual
	}
	if err != nil {
		return taskEdit{}, err
	}
	requested := make(map[string]bool, len(ids))
	for _, id := range ids {
		requested[id] = true
	}
	var original, moving, order []string
	for _, task := range tasks {
		if task.Group != group {
			continue
		}
		original = append(original, task.ID)
		if requested[task.ID] {
			moving = append(moving, task.ID)
		} else {
			order = append(order, task.ID)
		}
	}
	if len(moving) == 0 || len(moving) != len(ids) {
		return taskEdit{}, errTodayMoved
	}
	var index int
	if after != nil {
		index = slices.Index(order, *after) + 1
		if index == 0 {
			return taskEdit{}, errTodayDestination
		}
	}
	order = slices.Insert(order, index, moving...)
	if slices.Equal(order, original) {
		return taskEdit{}, nil
	}
	value, _ := json.Marshal(order)
	edit, err := writeFieldTx(ctx, tx, "list", "inbox", "today_order_"+group, string(value), "", now)
	if err != nil {
		return taskEdit{}, err
	}
	return edit, tx.Commit()
}
