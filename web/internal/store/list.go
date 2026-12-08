package store

import (
	"context"
	"database/sql"
	"errors"
	"time"
)

var ErrTitleSort = errors.New("Unicode title sorting is not available")

func ListTasks(ctx context.Context, db *sql.DB, now time.Time, id string) ([]OpenTask, error) {
	tx, err := db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var mode string
	var showDone bool
	if err := tx.QueryRowContext(ctx, `SELECT sort, show_done FROM lists WHERE id=? AND deleted=0`, id).Scan(&mode, &showDone); err != nil {
		return nil, err
	}
	window, err := taskCompletionWindow(ctx, tx, now)
	if err != nil {
		return nil, err
	}
	order := ""
	switch mode {
	case "due":
		order = `coalesce(t.due, t.start) IS NULL, coalesce(t.due, t.start), `
	case "start":
		order = `t.start IS NULL, t.start, `
	case "priority":
		order = `t.priority DESC, `
	case "title":
		return nil, ErrTitleSort
	}
	filter := ""
	if !showDone {
		filter = ` AND (t.done IS NULL OR ` + recentCompletion + `)`
	}
	return queryTasks(ctx, tx, `WHERE t.eff_deleted=0 AND t.eff_list=?5 AND t.eff_parent IS NULL AND t.project=0
		AND (t.log_of IS NULL OR (`+recentCompletion+` AND NOT EXISTS (SELECT 1 FROM tasks o WHERE o.id=t.log_of AND o.eff_parent IS NOT NULL)))`+filter+
		` ORDER BY (t.done IS NOT NULL AND NOT `+recentCompletion+`), `+order+`t.pos, t.id`,
		window[0], window[1], window[2], window[3], id)
}
