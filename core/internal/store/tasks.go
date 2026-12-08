package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/juev/lists/core/internal/hlc"
	"github.com/juev/lists/core/internal/registers"
	"golang.org/x/text/cases"
	"golang.org/x/text/language"
)

// RenameTask changes a title and its sync register in the same transaction.
func RenameTask(ctx context.Context, db *sql.DB, id, title string, now time.Time) error {
	title = strings.TrimSpace(title)
	if title == "" || !utf8.ValidString(title) {
		return errors.New("invalid title")
	}
	return setTaskField(ctx, db, id, "title", title, now)
}

func SetTaskNotes(ctx context.Context, db *sql.DB, id, notes string, now time.Time) error {
	if !utf8.ValidString(notes) {
		return errors.New("invalid notes")
	}
	return setTaskField(ctx, db, id, "notes", notes, now)
}

func SetTaskDeleted(ctx context.Context, db *sql.DB, id string, deleted bool, now time.Time) error {
	return setTaskField(ctx, db, id, "deleted", deleted, now)
}

func EmptyTrash(ctx context.Context, db *sql.DB, now time.Time) (int, error) {
	return purgeTasks(ctx, db, now, `t.deleted=1 AND t.purged=0`)
}

func ClearCompleted(ctx context.Context, db *sql.DB, before *string, now time.Time) (int, error) {
	if before != nil {
		day, err := time.Parse(dateLayout, *before)
		if err != nil || day.Format(dateLayout) != *before {
			return 0, fmt.Errorf("%w: bad date: %s", ErrTaskDate, *before)
		}
	}
	return purgeTasks(ctx, db, now, completedCondition+` AND (?1 IS NULL OR substr(t.done,1,10)<?1)`, before)
}

func purgeTasks(ctx context.Context, db *sql.DB, now time.Time, where string, args ...any) (int, error) {
	var removed int
	err := writeTransaction(ctx, db, func(tx *sql.Tx) error {
		return applyTaskWrites(ctx, tx, nil, now, func(tx *sql.Tx) ([]taskWrite, error) {
			ids, err := scanIDs(ctx, tx, `SELECT t.id FROM tasks t WHERE `+where+` ORDER BY t.id`, args...)
			if err != nil {
				return nil, err
			}
			tasks := make([]taskWrite, 0, len(ids))
			for _, id := range ids {
				tasks = append(tasks, taskWrite{id, []taskField{{"purged", true}}})
			}
			removed = len(tasks)
			return tasks, nil
		})
	})
	if err != nil {
		return 0, err
	}
	return removed, nil
}

var ErrTaskDate = errors.New("invalid task date")
var ErrSubtaskField = errors.New("a subtask has a title only")
var ErrTaskTag = errors.New("invalid tag")
var ErrTaskRepeat = errors.New("invalid repeat rule")
var ErrTaskTitle = errors.New("invalid title")
var ErrTaskDepth = errors.New("a subtask has no subtasks")

func SetTaskDate(ctx context.Context, db *sql.DB, id, field, value string, now time.Time) error {
	if field != "start" && field != "due" && field != "remind" {
		return errors.New("invalid task date field")
	}
	if value == "" {
		return setTaskField(ctx, db, id, field, nil, now)
	}
	layout := dateLayout
	if len(value) > len(dateLayout) {
		layout = "2006-01-02T15:04"
	}
	date, err := time.Parse(layout, value)
	if err != nil || date.Format(layout) != value {
		return ErrTaskDate
	}
	return setTaskField(ctx, db, id, field, value, now)
}

func SetTaskPriority(ctx context.Context, db *sql.DB, id string, priority int, now time.Time) error {
	if priority < 0 || priority > 3 {
		return errors.New("invalid priority")
	}
	return setTaskField(ctx, db, id, "priority", priority, now)
}

func SetProject(ctx context.Context, db *sql.DB, id string, project bool, now time.Time) error {
	return writeTask(ctx, db, id, now, func(tx *sql.Tx) ([]taskField, error) {
		var nested, wasProject, hasChildren bool
		if err := tx.QueryRowContext(ctx, `SELECT t.eff_parent IS NOT NULL,t.project,
			EXISTS(SELECT 1 FROM tasks c WHERE c.eff_parent=t.id AND c.purged=0 AND c.log_of IS NULL)
			FROM tasks t WHERE t.id=? AND t.purged=0`, id).Scan(&nested, &wasProject, &hasChildren); err != nil {
			return nil, err
		}
		if project && nested {
			return nil, errors.New("only a top-level task can be a project")
		}
		if !project && wasProject && hasChildren {
			return nil, errors.New("a project with tasks is not turned back into a task")
		}
		return []taskField{{"project", project}}, nil
	})
}

func cleanTag(tag string) string {
	return cases.Lower(language.Und).String(strings.TrimLeft(strings.TrimSpace(tag), "#"))
}

func SetTaskTag(ctx context.Context, db *sql.DB, id, tag string, add bool, now time.Time) error {
	if !utf8.ValidString(tag) {
		return errors.New("invalid UTF-8 tag")
	}
	field, err := registers.TagField(cleanTag(tag), add)
	if err != nil {
		return fmt.Errorf("%w: %v", ErrTaskTag, err)
	}
	return setTaskField(ctx, db, id, field, add, now)
}

func SetTaskRepeat(ctx context.Context, db *sql.DB, id, raw string, now time.Time) error {
	if raw == "" {
		return setTaskField(ctx, db, id, "repeat", nil, now)
	}
	var rule repeat
	if err := json.Unmarshal([]byte(raw), &rule); err != nil || !validImportRepeat(&rule) {
		return ErrTaskRepeat
	}
	*rule.Interval = max(1, *rule.Interval)
	return writeTask(ctx, db, id, now, func(tx *sql.Tx) ([]taskField, error) {
		var anchor string
		var subtask bool
		if err := tx.QueryRowContext(ctx, `SELECT coalesce(t.due,t.start,''),
			EXISTS(SELECT 1 FROM tasks p WHERE p.id=t.eff_parent AND p.project=0)
			FROM tasks t WHERE t.id=? AND t.purged=0`, id).Scan(&anchor, &subtask); err != nil {
			return nil, err
		}
		if subtask {
			return nil, ErrSubtaskField
		}
		if rule.Freq == "monthly" && rule.Monthday == nil && rule.Nth == nil && !rule.FromDone && len(anchor) >= len(dateLayout) {
			if date, err := time.Parse(dateLayout, anchor[:len(dateLayout)]); err == nil {
				day := uint32(date.Day())
				rule.Monthday = &day
			}
		}
		return []taskField{{"repeat", rule}}, nil
	})
}

func setTaskField(ctx context.Context, db *sql.DB, id, field string, value any, now time.Time) error {
	return writeTask(ctx, db, id, now, func(tx *sql.Tx) ([]taskField, error) {
		var subtask bool
		if err := tx.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM tasks p WHERE p.id=t.eff_parent AND p.project=0)
			FROM tasks t WHERE t.id=? AND t.purged=0`, id).Scan(&subtask); err != nil {
			return nil, err
		}
		if subtask && field != "title" && field != "deleted" && !(field == "repeat" && value == nil) {
			return nil, ErrSubtaskField
		}
		return []taskField{{field, value}}, nil
	})
}

type taskField struct {
	name  string
	value any
}

type taskWrite struct {
	id     string
	fields []taskField
}

func writeTask(ctx context.Context, db *sql.DB, id string, now time.Time, prepare func(*sql.Tx) ([]taskField, error)) error {
	return writeTasks(ctx, db, now, func(tx *sql.Tx) ([]taskWrite, error) {
		fields, err := prepare(tx)
		return []taskWrite{{id, fields}}, err
	})
}

func writeTasks(ctx context.Context, db *sql.DB, now time.Time, prepare func(*sql.Tx) ([]taskWrite, error)) error {
	return writeUndoTransaction(ctx, db, func(tx *sql.Tx, step *undoStep) error {
		return applyTaskWrites(ctx, tx, step, now, prepare)
	})
}

func writeTasksReturning(ctx context.Context, db *sql.DB, id string, now time.Time, prepare func(*sql.Tx) ([]taskWrite, error)) (OpenTask, error) {
	var result OpenTask
	err := writeUndoTransaction(ctx, db, func(tx *sql.Tx, step *undoStep) error {
		if err := applyTaskWrites(ctx, tx, step, now, prepare); err != nil {
			return err
		}
		var err error
		result, err = ReadTask(ctx, tx, id)
		return err
	})
	return result, err
}

func applyTaskWrites(ctx context.Context, tx *sql.Tx, step *undoStep, now time.Time, prepare func(*sql.Tx) ([]taskWrite, error)) error {
	tasks, err := prepare(tx)
	if err != nil || len(tasks) == 0 {
		return err
	}
	clock, err := loadWriteClock(ctx, tx)
	if err != nil {
		return err
	}
	for _, task := range tasks {
		if err := writeNotedFields(ctx, tx, clock, now, "task", task.id, task.fields, step); err != nil {
			return err
		}
		if err := materializeTask(ctx, tx, task.id); err != nil {
			return err
		}
	}
	return rebuildTree(ctx, tx)
}

func writeTransaction(ctx context.Context, db *sql.DB, write func(*sql.Tx) error) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var schema string
	if err := tx.QueryRowContext(ctx, `SELECT value FROM meta WHERE key='schema_version'`).Scan(&schema); err != nil {
		return err
	}
	if schema != "2" {
		return errors.New("unsupported Lists database schema; expected version 2")
	}
	if err := write(tx); err != nil {
		return err
	}
	return tx.Commit()
}

func loadWriteClock(ctx context.Context, tx *sql.Tx) (*hlc.Clock, error) {
	var device string
	var last sql.NullString
	if err := tx.QueryRowContext(ctx, `SELECT value, (SELECT max(stamp) FROM fields) FROM meta WHERE key='device'`).Scan(&device, &last); err != nil {
		return nil, err
	}
	if last.Valid && !hlc.Valid(last.String) {
		return nil, errors.New("invalid stored clock")
	}
	clock := hlc.New(device, last.String)
	return &clock, nil
}

func writeFields(ctx context.Context, tx *sql.Tx, clock *hlc.Clock, now time.Time, kind, id string, fields []taskField) error {
	return writeNotedFields(ctx, tx, clock, now, kind, id, fields, nil)
}

func writeNotedFields(ctx context.Context, tx *sql.Tx, clock *hlc.Clock, now time.Time, kind, id string, fields []taskField, step *undoStep) error {
	for _, field := range fields {
		if _, err := writeField(ctx, tx, clock, now, kind, id, field, step); err != nil {
			return err
		}
	}
	return nil
}

func writeField(ctx context.Context, tx *sql.Tx, clock *hlc.Clock, now time.Time, kind, id string, field taskField, step *undoStep) (string, error) {
	value, err := json.Marshal(field.value)
	if err != nil {
		return "", err
	}
	stamp := clock.Tick(uint64(max(0, now.UnixMilli())))
	if step != nil {
		if err := step.note(ctx, tx, undoRegister{undoObject{kind, id}, field.name}, stamp); err != nil {
			return "", err
		}
	}
	changed, err := registers.Apply(ctx, tx, registers.Change{Kind: kind, ID: id, Field: field.name, Value: value, Stamp: stamp}, true)
	if err == nil && !changed {
		err = errors.New("field stamp did not advance")
	}
	return stamp, err
}
