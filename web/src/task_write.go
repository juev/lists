package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/juev/lists/web/internal/hlc"
)

var errInvalidTaskID = errors.New("invalid task id")
var errInvalidTitle = errors.New("invalid task title")
var errInvalidMoment = errors.New("bad date")
var errSubtaskField = errors.New("a subtask has a title only")
var errNestedProject = errors.New("only a top-level task can be a project")
var errProjectHasTasks = errors.New("a project with tasks is not turned back into a task")

const momentPadding = `[\t\n\f\r ]*`

// The Rust parser accepts unpadded fields and leading ASCII padding on numbers.
var taskMoment = regexp.MustCompile(`^([+-]?)` + momentPadding + `([0-9]{1,4})-` +
	momentPadding + `([0-9]{1,2})-` + momentPadding + `([0-9]{1,2})` +
	`(?:T` + momentPadding + `([0-9]{1,2}):` + momentPadding + `([0-9]{1,2}))?$`)

func taskMomentDay(text string) uint32 {
	date, ok := parseTaskMoment(text)
	if !ok || (!strings.ContainsRune(text, 'T') && len(text) != 10) {
		return 0
	}
	return uint32(date.Day())
}

func parseTaskMoment(text string) (time.Time, bool) {
	parts := taskMoment.FindStringSubmatch(text)
	if parts == nil {
		return time.Time{}, false
	}
	year, _ := strconv.Atoi(parts[1] + parts[2])
	month, _ := strconv.Atoi(parts[3])
	day, _ := strconv.Atoi(parts[4])
	hour, _ := strconv.Atoi(parts[5])
	minute, _ := strconv.Atoi(parts[6])
	date := time.Date(year, time.Month(month), day, 0, 0, 0, 0, time.UTC)
	y, m, d := date.Date()
	return date, y == year && int(m) == month && d == day && hour < 24 && minute < 60
}

type taskEdit struct {
	id, field, before, previousStamp, written string
	keepOnUndo, deleteOnUndo                  bool
}

func renameTask(ctx context.Context, db *sql.DB, id, title string, now time.Time) error {
	_, err := editTaskText(ctx, db, id, "title", title, now)
	return err
}

func editTaskText(ctx context.Context, db *sql.DB, id, field, text string, now time.Time) (taskEdit, error) {
	if field == "title" {
		text = strings.TrimSpace(text)
	}
	if (field == "title" && text == "") || !utf8.ValidString(text) {
		return taskEdit{}, errInvalidTitle
	}
	switch field {
	case "start", "due", "remind":
		if text == "" {
			return writeTaskField(ctx, db, id, field, "null", "", now)
		}
		if taskMomentDay(text) == 0 {
			return taskEdit{}, errInvalidMoment
		}
	}
	value, _ := json.Marshal(text)
	return writeTaskField(ctx, db, id, field, string(value), "", now)
}

func writeTaskField(ctx context.Context, db *sql.DB, id, field, value, expected string, now time.Time) (taskEdit, error) {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return taskEdit{}, err
	}
	defer tx.Rollback()
	if field == "repeat" && value != "null" && expected == "" {
		value, err = normalizeRepeat(ctx, tx, id, value)
		if err != nil {
			return taskEdit{}, err
		}
	}
	edit, err := writeTaskFieldTx(ctx, tx, id, field, value, expected, now)
	if err != nil || edit.written == "" {
		return edit, err
	}
	return edit, tx.Commit()
}

func writeTaskFieldTx(ctx context.Context, tx *sql.Tx, id, field, value, expected string, now time.Time) (taskEdit, error) {
	var edit taskEdit
	if id == "" || len(id) > 200 || !utf8.ValidString(id) {
		return edit, errInvalidTaskID
	}
	tag, isTag := strings.CutPrefix(field, "tag:")
	var projection string
	switch field {
	case "title":
		projection = `UPDATE tasks SET title=? WHERE id=? AND purged=0`
	case "notes":
		projection = `UPDATE tasks SET notes=? WHERE id=? AND purged=0`
	case "priority":
		projection = `UPDATE tasks SET priority=? WHERE id=? AND purged=0`
	case "start":
		projection = `UPDATE tasks SET start=? WHERE id=? AND purged=0`
	case "due":
		projection = `UPDATE tasks SET due=? WHERE id=? AND purged=0`
	case "remind":
		projection = `UPDATE tasks SET remind=? WHERE id=? AND purged=0`
	case "repeat":
		projection = `UPDATE tasks SET repeat=? WHERE id=? AND purged=0`
	case "deleted":
		projection = `UPDATE tasks SET deleted=? WHERE id=? AND purged=0`
	case "project":
		projection = `UPDATE tasks SET project=? WHERE id=? AND purged=0`
	case "list":
		projection = `UPDATE tasks SET list_id=coalesce(?1,'inbox'),eff_list=coalesce((SELECT id FROM lists WHERE id=?1 AND deleted=0),'inbox') WHERE id=?2 AND purged=0`
	case "pos":
		projection = `UPDATE tasks SET pos=coalesce(?,'') WHERE id=? AND purged=0`
	case "parent":
		projection = `UPDATE tasks SET parent_id=?1,eff_parent=?1,
			parent_stamp=(SELECT stamp FROM fields WHERE kind='task' AND id=?2 AND field='parent'),
			eff_list=(SELECT eff_list FROM tasks WHERE id=?1),eff_deleted=(SELECT eff_deleted FROM tasks WHERE id=?1)
			WHERE id=?2 AND purged=0`
	case "log_of":
		projection = `UPDATE tasks SET log_of=? WHERE id=? AND purged=0`
	case "undo": // Occurrence metadata has no projected column.
	case "done", "wont":
	default:
		if !isTag {
			return edit, errors.New("unsupported task field")
		}
	}
	var schema, derived, device, last string
	if err := tx.QueryRowContext(ctx, `SELECT
		coalesce((SELECT value FROM meta WHERE key='schema_version'), ''),
		coalesce((SELECT value FROM meta WHERE key='derived_version'), ''),
		coalesce((SELECT value FROM meta WHERE key='device'), ''),
		coalesce((SELECT max(stamp) FROM fields), '')`).Scan(&schema, &derived, &device, &last); err != nil {
		return edit, err
	}
	if schema != "2" || derived != "5" {
		return edit, errors.New("unsupported data schema")
	}
	if !hlc.Valid("000000000000-0000-"+device) || (last != "" && !hlc.Valid(last)) {
		return edit, errors.New("invalid stored clock")
	}
	edit.id, edit.field, edit.before = id, field, "null"
	err := tx.QueryRowContext(ctx, `SELECT value,stamp FROM fields WHERE kind='task' AND id=? AND field=?`, id, field).Scan(&edit.before, &edit.previousStamp)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return taskEdit{}, err
	}
	if expected != "" && edit.previousStamp != expected {
		return taskEdit{}, nil
	}
	if field == "project" {
		var nested, hasTasks bool
		if err := tx.QueryRowContext(ctx, `SELECT eff_parent IS NOT NULL,
			project AND EXISTS(SELECT 1 FROM tasks c WHERE c.eff_parent=t.id AND c.purged=0 AND c.log_of IS NULL)
			FROM tasks t WHERE t.id=? AND t.purged=0`, id).Scan(&nested, &hasTasks); err != nil {
			return edit, err
		}
		if strings.TrimSpace(value) == "true" && nested {
			return edit, errNestedProject
		}
		if strings.TrimSpace(value) != "true" && hasTasks {
			return edit, errProjectHasTasks
		}
	} else if field != "title" && field != "deleted" && field != "done" && field != "wont" {
		var subtask bool
		if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM tasks p WHERE p.id=t.eff_parent AND p.project=0)
			FROM tasks t WHERE t.id=? AND t.purged=0`, id).Scan(&subtask); err != nil {
			return edit, err
		}
		if subtask && !(field == "repeat" && value == "null") {
			if expected != "" {
				return taskEdit{}, nil
			}
			return edit, errSubtaskField
		}
	}
	clock := hlc.New(device, last)
	stamp := clock.Tick(uint64(max(0, now.UnixMilli())))
	if !hlc.Valid(stamp) {
		return edit, errors.New("clock exceeds the stamp range")
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO fields(kind,id,field,value,stamp,dirty)
		VALUES('task',?,?,?,?,1)
		ON CONFLICT(kind,id,field) DO UPDATE SET value=excluded.value, stamp=excluded.stamp, dirty=1`, id, field, value, stamp); err != nil {
		return edit, err
	}
	if isTag {
		if strings.TrimSpace(value) == "true" {
			_, err = tx.ExecContext(ctx, `INSERT INTO task_tags(task_id,tag) VALUES (?,?) ON CONFLICT(task_id,tag) DO NOTHING`, id, tag)
		} else {
			_, err = tx.ExecContext(ctx, `DELETE FROM task_tags WHERE task_id=? AND tag=?`, id, tag)
		}
	} else if field == "done" || field == "wont" {
		err = projectTaskClose(ctx, tx, id)
	} else if field == "undo" {
		err = nil
	} else {
		err = projectTaskField(ctx, tx, field, projection, id, value)
	}
	if err != nil {
		return edit, err
	}
	edit.written = stamp
	return edit, nil
}

func projectTaskField(ctx context.Context, tx *sql.Tx, field, projection, id, value string) error {
	var projected any
	if field == "deleted" || field == "project" {
		projected = strings.TrimSpace(value) == "true"
	} else if field == "repeat" {
		if value != "null" {
			projected = value
		}
	} else if field == "priority" {
		var n int64
		if err := json.Unmarshal([]byte(value), &n); err != nil {
			return err
		}
		projected = min(3, max(0, n))
	} else if value != "null" || field == "title" || field == "notes" {
		var text string
		if err := json.Unmarshal([]byte(value), &text); err != nil {
			return err
		}
		projected = text
	}
	updated, err := tx.ExecContext(ctx, projection, projected, id)
	if err != nil {
		return err
	}
	count, err := updated.RowsAffected()
	if err != nil {
		return err
	}
	if count != 1 {
		return sql.ErrNoRows
	}
	if field == "deleted" {
		// Parent links do not change, so only this subtree's visibility needs recomputing.
		_, err := tx.ExecContext(ctx, `WITH RECURSIVE subtree(id,gone) AS (
			SELECT t.id, t.deleted OR t.purged OR coalesce(p.eff_deleted,0)
			FROM tasks t LEFT JOIN tasks p ON p.id=t.eff_parent WHERE t.id=?
			UNION
			SELECT t.id, t.deleted OR t.purged OR s.gone FROM tasks t JOIN subtree s ON t.eff_parent=s.id
		) UPDATE tasks SET eff_deleted=s.gone FROM subtree s WHERE tasks.id=s.id AND tasks.eff_deleted!=s.gone`, id)
		return err
	}
	return nil
}
