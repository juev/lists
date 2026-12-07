package store

import (
	"context"
	"database/sql"
	"slices"
	"time"

	"github.com/juev/lists/core/internal/hlc"
	"github.com/juev/lists/core/internal/ordering"
)

func tidySubtasks(ctx context.Context, tx *sql.Tx, clock *hlc.Clock, now time.Time) error {
	write := func(kind, id string, fields ...taskField) error {
		if err := writeFields(ctx, tx, clock, now, kind, id, fields); err != nil {
			return err
		}
		return materializeEntity(ctx, tx, kind, id)
	}
	for {
		rows, err := tx.QueryContext(ctx, `SELECT t.id,p.id,g.id FROM tasks t JOIN tasks p ON p.id=t.eff_parent
			JOIN tasks g ON g.id=p.eff_parent WHERE t.log_of IS NULL AND p.project=0 AND g.project=0
			AND (g.eff_parent IS NULL OR EXISTS (SELECT 1 FROM tasks x WHERE x.id=g.eff_parent AND x.project=1))
			ORDER BY g.id,p.pos,p.id,t.pos,t.id`)
		if err != nil {
			return err
		}
		type nestedTask struct{ id, former, top string }
		var nested []nestedTask
		for rows.Next() {
			var t nestedTask
			if err := rows.Scan(&t.id, &t.former, &t.top); err != nil {
				rows.Close()
				return err
			}
			nested = append(nested, t)
		}
		if err := rows.Close(); err != nil {
			return err
		}
		if err := rows.Err(); err != nil {
			return err
		}
		if len(nested) == 0 {
			break
		}
		// Persist any cycle cuts before raising: new parent stamps can move the cut.
		cuts, err := scanIDs(ctx, tx, `SELECT id FROM tasks WHERE parent_id IS NOT NULL AND eff_parent IS NULL
			AND (parent_id=id OR parent_id IN (SELECT id FROM tasks)) ORDER BY id`)
		if err != nil {
			return err
		}
		for _, cut := range cuts {
			if err := write("task", cut, taskField{"parent", nil}); err != nil {
				return err
			}
		}
		type sibling struct{ id, pos string }
		var siblings []sibling
		var above, parent, anchor string
		for _, task := range nested {
			if task.top != above {
				r, err := tx.QueryContext(ctx, `SELECT id,pos FROM tasks WHERE eff_parent=? ORDER BY pos,id`, task.top)
				if err != nil {
					return err
				}
				siblings = siblings[:0]
				for r.Next() {
					var s sibling
					if err := r.Scan(&s.id, &s.pos); err != nil {
						r.Close()
						return err
					}
					siblings = append(siblings, s)
				}
				if err := r.Close(); err != nil {
					return err
				}
				if err := r.Err(); err != nil {
					return err
				}
				above, parent = task.top, ""
			}
			if task.former != parent {
				parent, anchor = task.former, task.former
			}
			var lo, hi string
			at := slices.IndexFunc(siblings, func(s sibling) bool { return s.id == anchor })
			if at >= 0 {
				lo = siblings[at].pos
				if at+1 < len(siblings) {
					hi = siblings[at+1].pos
				}
			} else {
				at = len(siblings) - 1
			}
			pos := ordering.Between(lo, hi)
			if err := write("task", task.id, taskField{"parent", task.top}, taskField{"pos", pos}); err != nil {
				return err
			}
			siblings = slices.Insert(siblings, at+1, sibling{task.id, pos})
			anchor = task.id
		}
		if err := rebuildTree(ctx, tx); err != nil {
			return err
		}
	}
	return clearSubtaskExtras(ctx, tx, write)
}

func clearSubtaskExtras(ctx context.Context, tx *sql.Tx, write func(string, string, ...taskField) error) error {
	r, err := tx.QueryContext(ctx, `SELECT t.id,t.notes<>'',t.start IS NOT NULL,t.due IS NOT NULL,t.priority<>0,
		t.repeat IS NOT NULL,t.remind IS NOT NULL FROM tasks t JOIN tasks p ON p.id=t.eff_parent WHERE t.log_of IS NULL AND p.project=0
		AND (t.notes<>'' OR t.start IS NOT NULL OR t.due IS NOT NULL OR t.priority<>0 OR t.repeat IS NOT NULL OR t.remind IS NOT NULL
		OR EXISTS(SELECT 1 FROM task_tags g WHERE g.task_id=t.id) OR EXISTS(SELECT 1 FROM attachments a WHERE a.task_id=t.id AND a.deleted=0)) ORDER BY t.id`)
	if err != nil {
		return err
	}
	type line struct {
		id  string
		set [6]bool
	}
	var lines []line
	for r.Next() {
		var l line
		if err := r.Scan(&l.id, &l.set[0], &l.set[1], &l.set[2], &l.set[3], &l.set[4], &l.set[5]); err != nil {
			r.Close()
			return err
		}
		lines = append(lines, l)
	}
	if err := r.Close(); err != nil {
		return err
	}
	if err := r.Err(); err != nil {
		return err
	}
	for _, l := range lines {
		var fields []taskField
		for i, name := range [...]string{"notes", "start", "due", "priority", "repeat", "remind"} {
			if l.set[i] {
				fields = append(fields, taskField{name, nil})
			}
		}
		tags, err := scanIDs(ctx, tx, `SELECT tag FROM task_tags WHERE task_id=? ORDER BY tag`, l.id)
		if err != nil {
			return err
		}
		for _, tag := range tags {
			fields = append(fields, taskField{"tag:" + tag, false})
		}
		if len(fields) > 0 {
			if err := write("task", l.id, fields...); err != nil {
				return err
			}
		}
		files, err := scanIDs(ctx, tx, `SELECT id FROM attachments WHERE task_id=? AND deleted=0 ORDER BY id`, l.id)
		if err != nil {
			return err
		}
		for _, id := range files {
			if err := write("attachment", id, taskField{"deleted", true}); err != nil {
				return err
			}
		}
	}
	_, err = tx.ExecContext(ctx, `DELETE FROM meta WHERE key='tidy_hold'`)
	return err
}

func scanIDs(ctx context.Context, q taskQuerier, query string, args ...any) ([]string, error) {
	rows, err := q.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}
