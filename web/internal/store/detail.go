package store

import (
	"context"
	"database/sql"
	"os"
)

func Task(ctx context.Context, tx *sql.Tx, id string) (OpenTask, error) {
	tasks, err := queryTasks(ctx, tx, `WHERE t.id=? AND t.purged=0`, id)
	if err != nil {
		return OpenTask{}, err
	}
	if len(tasks) == 0 {
		return OpenTask{}, sql.ErrNoRows
	}
	return tasks[0], nil
}

func TaskDetails(ctx context.Context, db *sql.DB, dir, id string) (OpenTask, []OpenTask, []Attachment, error) {
	tx, err := db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return OpenTask{}, nil, nil, err
	}
	defer tx.Rollback()
	task, err := Task(ctx, tx, id)
	if err != nil {
		return OpenTask{}, nil, nil, err
	}
	subs, err := queryTasks(ctx, tx, `WHERE t.eff_parent=? AND t.deleted=0 AND t.purged=0 ORDER BY t.pos,t.id`, id)
	if err != nil {
		return OpenTask{}, nil, nil, err
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return OpenTask{}, nil, nil, err
	}
	defer root.Close()
	files, err := attachments(ctx, tx, root, id)
	return task, subs, files, err
}
