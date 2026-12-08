package store

import (
	"context"
	"database/sql"
	"errors"
	"time"
)

// MoveTask places a task after a sibling, or first when no sibling matches.
func MoveTask(ctx context.Context, db *sql.DB, id, list, parent, after string, now time.Time) error {
	return writeTasks(ctx, db, now, func(tx *sql.Tx) ([]taskWrite, error) {
		var currentParent, currentList string
		var project, subtask, hasChildren bool
		if err := tx.QueryRowContext(ctx, `SELECT coalesce(t.eff_parent,''),t.eff_list,t.project,
			EXISTS(SELECT 1 FROM tasks p WHERE p.id=t.eff_parent AND p.project=0),
			EXISTS(SELECT 1 FROM tasks c WHERE c.eff_parent=t.id)
			FROM tasks t WHERE t.id=? AND t.purged=0`, id).Scan(&currentParent, &currentList, &project, &subtask, &hasChildren); err != nil {
			return nil, err
		}
		if parent == id {
			return nil, errors.New("a task cannot be moved into itself")
		}
		if currentParent != parent && subtask {
			return nil, errors.New("a subtask stays with its task")
		}
		var fields []taskField
		var constraint, container string
		if parent != "" {
			var parentProject bool
			if err := tx.QueryRowContext(ctx, `SELECT project FROM tasks WHERE id=? AND purged=0`, parent).Scan(&parentProject); err != nil {
				return nil, err
			}
			if currentParent != parent {
				if !parentProject {
					return nil, errors.New("a task does not become a subtask")
				}
				if project || hasChildren {
					return nil, errors.New("a task with tasks under it stays at the top level")
				}
			}
			fields = []taskField{{"parent", parent}}
			constraint, container = `eff_parent=?`, parent
		} else {
			if list == "" {
				list = currentList
			}
			var found int
			if err := tx.QueryRowContext(ctx, `SELECT 1 FROM lists WHERE id=? AND deleted=0`, list).Scan(&found); err != nil {
				return nil, err
			}
			fields = []taskField{{"parent", nil}, {"list", list}}
			constraint, container = `eff_list=? AND eff_parent IS NULL`, list
		}
		rows, err := tx.QueryContext(ctx, `SELECT id,pos FROM tasks WHERE `+constraint+` AND id!=? AND eff_deleted=0 AND log_of IS NULL ORDER BY pos,id`, container, id)
		if err != nil {
			return nil, err
		}
		pos, err := siblingPosition(rows, after)
		if err != nil {
			return nil, err
		}
		// Persist the effective cuts before the new parent stamp can revive a cycle edge.
		cuts, err := scanIDs(ctx, tx, `SELECT id FROM tasks WHERE parent_id IS NOT NULL AND eff_parent IS NULL AND parent_id!=id AND parent_id IN (SELECT id FROM tasks) ORDER BY id`)
		if err != nil {
			return nil, err
		}
		if len(cuts) != 0 {
			clock, err := loadWriteClock(ctx, tx)
			if err != nil {
				return nil, err
			}
			for _, cut := range cuts {
				if err := writeFields(ctx, tx, clock, now, "task", cut, []taskField{{"parent", nil}}); err != nil {
					return nil, err
				}
				if err := materializeTask(ctx, tx, cut); err != nil {
					return nil, err
				}
			}
		}
		return []taskWrite{{id, append(fields, taskField{"pos", pos})}}, nil
	})
}
