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
var errMoveTarget = errors.New("a task goes only into a project")
var errMoveChildren = errors.New("a task with tasks under it stays at the top level")

func moveTask(ctx context.Context, db *sql.DB, id, target string, intoProject bool, now time.Time) ([]taskEdit, error) {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var subtask bool
	var last, list string
	parent := "null"
	if intoProject {
		var isProject, alreadyThere, mustStay bool
		if err := tx.QueryRowContext(ctx, `SELECT p.project,p.eff_list,coalesce(t.eff_parent=p.id,0),
			EXISTS(SELECT 1 FROM tasks prev WHERE prev.id=t.eff_parent AND prev.project=0),
			t.project OR EXISTS(SELECT 1 FROM tasks c WHERE c.eff_parent=t.id),
			coalesce((SELECT max(pos) FROM tasks WHERE eff_parent=p.id),'')
			FROM tasks t,tasks p WHERE t.id=? AND t.purged=0 AND p.id=? AND p.purged=0`,
			id, target).Scan(&isProject, &list, &alreadyThere, &subtask, &mustStay, &last); err != nil {
			return nil, err
		}
		if !isProject {
			return nil, errMoveTarget
		}
		if alreadyThere {
			return nil, nil
		}
		if subtask {
			return nil, errMoveSubtask
		}
		if mustStay {
			return nil, errMoveChildren
		}
		value, _ := json.Marshal(target)
		parent = string(value)
	} else {
		list = target
		if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM tasks p WHERE p.id=t.eff_parent AND p.project=0),
		coalesce((SELECT max(pos) FROM tasks WHERE eff_list=l.id AND eff_parent IS NULL),'')
		FROM tasks t, lists l WHERE t.id=? AND t.purged=0 AND l.id=? AND l.deleted=0`, id, list).Scan(&subtask, &last); err != nil {
			return nil, err
		}
		if subtask {
			return nil, errMoveSubtask
		}
	}
	listJSON, _ := json.Marshal(list)
	posJSON, _ := json.Marshal(taskPosition(last, ""))
	fields := [][2]string{{"parent", parent}, {"list", string(listJSON)}, {"pos", string(posJSON)}}
	edits := make([]taskEdit, 0, len(fields))
	for _, field := range fields {
		edit, err := writeFieldTx(ctx, tx, "task", id, field[0], field[1], "", now)
		if err != nil {
			return nil, err
		}
		edits = append(edits, edit)
	}
	return edits, tx.Commit()
}
