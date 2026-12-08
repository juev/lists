package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"time"
)

var errMoveSubtask = errors.New("a subtask stays with its task")
var errMoveCycle = errors.New("a task cannot be moved under itself")

func moveToList(ctx context.Context, db *sql.DB, id, list string, now time.Time) ([]taskEdit, error) {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var subtask bool
	var last string
	if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM tasks p WHERE p.id=t.eff_parent AND p.project=0),
		coalesce((SELECT max(pos) FROM tasks WHERE eff_list=l.id AND eff_parent IS NULL),'')
		FROM tasks t, lists l WHERE t.id=? AND t.purged=0 AND l.id=? AND l.deleted=0`, id, list).Scan(&subtask, &last); err != nil {
		return nil, err
	}
	if subtask {
		return nil, errMoveSubtask
	}
	listJSON, _ := json.Marshal(list)
	posJSON, _ := json.Marshal(taskPosition(last, ""))
	fields := [][2]string{{"parent", "null"}, {"list", string(listJSON)}, {"pos", string(posJSON)}}
	edits := make([]taskEdit, 0, len(fields))
	for _, field := range fields {
		edit, err := writeTaskFieldTx(ctx, tx, id, field[0], field[1], "", now)
		if err != nil {
			return nil, err
		}
		edits = append(edits, edit)
	}
	return edits, tx.Commit()
}
