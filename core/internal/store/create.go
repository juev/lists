package store

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/juev/lists/core/internal/ordering"
	"github.com/juev/lists/core/internal/registers"
)

// CreateTask appends a top-level task to the specified list.
func CreateTask(ctx context.Context, db *sql.DB, list, title string, now time.Time) (string, error) {
	task, err := createTask(ctx, db, list, quickDraft{title: title}, false, false, now)
	return task.ID, err
}

func CreateProject(ctx context.Context, db *sql.DB, list, title string, now time.Time) (string, error) {
	task, err := createTask(ctx, db, list, quickDraft{title: title}, true, false, now)
	return task.ID, err
}

func CreateChild(ctx context.Context, db *sql.DB, parent, title string, now time.Time) (OpenTask, error) {
	return createChild(ctx, db, parent, title, false, now)
}

func QuickAddUnder(ctx context.Context, db *sql.DB, parent, text string, now time.Time) (OpenTask, error) {
	return createChild(ctx, db, parent, text, true, now)
}

func createChild(ctx context.Context, db *sql.DB, parent, text string, quick bool, now time.Time) (OpenTask, error) {
	title := strings.TrimSpace(text)
	if title == "" || !utf8.ValidString(title) {
		return OpenTask{}, ErrTaskTitle
	}
	id := newTaskID(now)
	return writeTasksReturning(ctx, db, id, now, func(tx *sql.Tx) ([]taskWrite, error) {
		var list string
		var last, front sql.NullString
		var project, tooDeep bool
		if err := tx.QueryRowContext(ctx, `SELECT p.eff_list,(SELECT max(pos) FROM tasks WHERE eff_parent=p.id),
			(SELECT min(pos) FROM tasks WHERE eff_parent=p.id AND eff_deleted=0 AND log_of IS NULL AND ?2 AND p.project=1),p.project,
			p.project=0 AND EXISTS(SELECT 1 FROM tasks g WHERE g.id=p.eff_parent AND g.project=0)
			FROM tasks p WHERE p.id=?1 AND p.purged=0`, parent, quick).Scan(&list, &last, &front, &project, &tooDeep); err != nil {
			return nil, err
		}
		if tooDeep {
			return nil, ErrTaskDepth
		}
		var draft quickDraft
		if quick && project {
			last.String = ""
			draft = parseQuickAdd(title, civilDay(now))
			title = draft.title
			if draft.listName != "" {
				title = strings.TrimSpace(title + " @" + draft.listName)
			}
			if title == "" {
				return nil, ErrTaskTitle
			}
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO tasks(id) VALUES (?)`, id); err != nil {
			return nil, err
		}
		fields, err := draft.fields([]taskField{{"parent", parent}, {"list", list}, {"pos", ordering.Between(last.String, front.String)}, {"title", title}})
		return []taskWrite{{id, fields}}, err
	})
}

func civilDay(now time.Time) time.Time {
	y, m, d := now.Date()
	return time.Date(y, m, d, 0, 0, 0, 0, time.UTC)
}

func createTask(ctx context.Context, db *sql.DB, list string, draft quickDraft, project, first bool, now time.Time) (OpenTask, error) {
	title := strings.TrimSpace(draft.title)
	if title == "" && draft.listName == "" || !utf8.ValidString(title) {
		return OpenTask{}, ErrTaskTitle
	}
	id := newTaskID(now)
	return writeTasksReturning(ctx, db, id, now, func(tx *sql.Tx) ([]taskWrite, error) {
		if draft.listName != "" {
			matched, err := quickList(ctx, tx, draft.listName)
			if err != nil {
				return nil, err
			}
			if matched == "" {
				title = strings.TrimSpace(title + " @" + draft.listName)
			} else {
				list = matched
			}
		}
		if title == "" {
			return nil, ErrTaskTitle
		}
		var priority int64
		var dueToday bool
		var last, front, setting sql.NullString
		if err := tx.QueryRowContext(ctx, `SELECT default_priority,default_due,
			(SELECT max(pos) FROM tasks WHERE eff_list=?1 AND eff_parent IS NULL AND NOT ?2),
			(SELECT min(pos) FROM tasks WHERE eff_list=?1 AND eff_parent IS NULL AND eff_deleted=0 AND log_of IS NULL AND ?2),
			(SELECT value FROM fields WHERE kind='settings' AND id='app' AND field='new_task_start')
			FROM lists WHERE id=?1 AND deleted=0`, list, first).Scan(&priority, &dueToday, &last, &front, &setting); err != nil {
			return nil, fmt.Errorf("task list: %w", err)
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO tasks (id) VALUES (?)`, id); err != nil {
			return nil, err
		}
		fields := []taskField{{"list", list}, {"pos", ordering.Between(last.String, front.String)}, {"title", title}}
		if project {
			return []taskWrite{{id, append(fields, taskField{"project", true})}}, nil
		}
		day := civilDay(now)
		due := draft.due
		if due == "" && dueToday {
			due = day.Format(dateLayout)
		}
		var days *uint32
		if json.Unmarshal([]byte(setting.String), &days) == nil && days != nil && *days <= 365 {
			start := day.AddDate(0, 0, int(*days)).Format(dateLayout)
			if due != "" {
				start = min(start, due[:len(dateLayout)])
			}
			fields = append(fields, taskField{"start", start})
		}
		draft.due = due
		if draft.priority == 0 {
			draft.priority = priority
		}
		fields, err := draft.fields(fields)
		return []taskWrite{{id, fields}}, err
	})
}

func (draft quickDraft) fields(fields []taskField) ([]taskField, error) {
	if draft.due != "" {
		fields = append(fields, taskField{"due", draft.due})
	}
	if draft.priority >= 1 && draft.priority <= 3 {
		fields = append(fields, taskField{"priority", draft.priority})
	}
	for _, tag := range draft.tags {
		key, err := registers.TagField(tag, true)
		if err != nil {
			return nil, fmt.Errorf("%w: %v", ErrTaskTag, err)
		}
		fields = append(fields, taskField{key, true})
	}
	return fields, nil
}

func newTaskID(now time.Time) string {
	var id [16]byte
	rand.Read(id[:])
	ms := uint64(now.UnixMilli())
	binary.BigEndian.PutUint32(id[:4], uint32(ms>>16))
	binary.BigEndian.PutUint16(id[4:6], uint16(ms))
	id[6] = id[6]&0x0f | 0x70
	id[8] = id[8]&0x3f | 0x80
	return formatUUID(id)
}

func formatUUID(id [16]byte) string {
	return fmt.Sprintf("%x-%x-%x-%x-%x", id[:4], id[4:6], id[6:8], id[8:10], id[10:])
}
