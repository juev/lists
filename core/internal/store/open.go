package store

import (
	"context"
	"database/sql"
)

type OpenTask struct {
	ID, ListID, Title string
	Due               sql.NullString
}

// OpenTasks lists unfinished top-level tasks in Lists' manual order.
func OpenTasks(ctx context.Context, db *sql.DB) ([]OpenTask, error) {
	return taskRows(ctx, db, [4]string{})
}

type taskQuerier interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}

func taskRows(ctx context.Context, db taskQuerier, window [4]string) ([]OpenTask, error) {
	rows, err := db.QueryContext(ctx, `SELECT t.id, t.eff_list, t.title, t.due FROM tasks t
		WHERE t.eff_deleted=0 AND t.eff_parent IS NULL AND t.project=0
		AND t.eff_list NOT IN (SELECT id FROM lists WHERE archived=1)
		AND ((t.done IS NULL AND t.log_of IS NULL) OR
			(?1 != '' AND substr(t.done_stamp,1,12) BETWEEN ?1 AND ?2 AND t.done BETWEEN ?3 AND ?4
			AND (t.log_of IS NULL OR NOT EXISTS (SELECT 1 FROM tasks o WHERE o.id=t.log_of AND o.eff_parent IS NOT NULL))))
		ORDER BY t.eff_list != 'inbox', (SELECT pos FROM lists WHERE id=t.eff_list), t.eff_list, t.pos, t.id`, window[0], window[1], window[2], window[3])
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	tasks := []OpenTask{}
	for rows.Next() {
		var task OpenTask
		if err := rows.Scan(&task.ID, &task.ListID, &task.Title, &task.Due); err != nil {
			return nil, err
		}
		tasks = append(tasks, task)
	}
	return tasks, rows.Err()
}
