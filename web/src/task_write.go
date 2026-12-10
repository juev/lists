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
	kind, id, field, before, previousStamp, written string
	keepOnUndo, deleteOnUndo                        bool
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
			return writeField(ctx, db, "task", id, field, "null", "", now)
		}
		if taskMomentDay(text) == 0 {
			return taskEdit{}, errInvalidMoment
		}
	}
	value, _ := json.Marshal(text)
	return writeField(ctx, db, "task", id, field, string(value), "", now)
}

func writeField(ctx context.Context, db *sql.DB, kind, id, field, value, expected string, now time.Time) (taskEdit, error) {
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
	edit, err := writeFieldTx(ctx, tx, kind, id, field, value, expected, now)
	if err != nil || edit.written == "" {
		return edit, err
	}
	return edit, tx.Commit()
}

func writeFieldTx(ctx context.Context, tx *sql.Tx, kind, id, field, value, expected string, now time.Time) (taskEdit, error) {
	var edit taskEdit
	if id == "" || len(id) > 200 || !utf8.ValidString(id) {
		return edit, errInvalidTaskID
	}
	tag, isTag := strings.CutPrefix(field, "tag:")
	var projection string
	if kind == "list" {
		switch field {
		case "name":
			projection = `UPDATE lists SET name=? WHERE id=? AND deleted=0`
		case "color":
			projection = `UPDATE lists SET color=? WHERE id=? AND deleted=0`
		case "sort":
			projection = `UPDATE lists SET sort=? WHERE id=? AND deleted=0`
		case "show_done":
			projection = `UPDATE lists SET show_done=? WHERE id=? AND deleted=0`
		case "deleted":
			projection = `UPDATE lists SET deleted=? WHERE id=? AND deleted=0`
		case "pos":
			projection = `UPDATE lists SET pos=? WHERE id=? AND deleted=0`
		case "today_sort", "today_order_current", "today_order_overdue":
		default:
			return edit, errors.New("unsupported list field")
		}
	} else if kind == "filter" {
		switch field {
		case "name":
			projection = `UPDATE filters SET name=? WHERE id=? AND deleted=0`
		case "spec":
			projection = `UPDATE filters SET spec=? WHERE id=? AND deleted=0`
		case "deleted":
			projection = `INSERT INTO filters(deleted,id) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET deleted=excluded.deleted`
		case "pos":
			projection = `UPDATE filters SET pos=? WHERE id=? AND deleted=0`
		default:
			return edit, errors.New("unsupported filter field")
		}
	} else if kind == "attachment" {
		switch field {
		case "deleted":
			projection = `INSERT INTO attachments(deleted,id) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET deleted=excluded.deleted`
		case "task":
			projection = `UPDATE attachments SET task_id=? WHERE id=?`
		case "name", "mime", "sha256", "size":
			projection = `UPDATE attachments SET ` + field + `=? WHERE id=?`
		default:
			return edit, errors.New("unsupported attachment field")
		}
	} else if kind == "settings" {
		if field != "keep_done" {
			return edit, errors.New("unsupported setting")
		}
	} else {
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
		case "purged":
			projection = `UPDATE tasks SET purged=? WHERE id=? AND purged=0`
		case "project":
			projection = `UPDATE tasks SET project=? WHERE id=? AND purged=0`
		case "list":
			projection = `UPDATE tasks SET list_id=coalesce(?1,'inbox') WHERE id=?2 AND purged=0`
		case "pos":
			projection = `UPDATE tasks SET pos=coalesce(?,'') WHERE id=? AND purged=0`
		case "parent":
			projection = `UPDATE tasks SET parent_id=?1,eff_parent=(SELECT id FROM tasks WHERE id=?1 AND id!=?2),
			parent_stamp=(SELECT stamp FROM fields WHERE kind='task' AND id=?2 AND field='parent') WHERE id=?2 AND purged=0`
		case "log_of":
			projection = `UPDATE tasks SET log_of=? WHERE id=? AND purged=0`
		case "undo":
		case "done", "wont":
		default:
			if !isTag {
				return edit, errors.New("unsupported task field")
			}
		}
	}
	clock, err := writeClock(ctx, tx)
	if err != nil {
		return edit, err
	}
	edit.kind, edit.id, edit.field, edit.before = kind, id, field, "null"
	err = tx.QueryRowContext(ctx, `SELECT value,stamp FROM fields WHERE kind=? AND id=? AND field=?`, kind, id, field).Scan(&edit.before, &edit.previousStamp)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return taskEdit{}, err
	}
	if expected != "" && edit.previousStamp != expected {
		return taskEdit{}, nil
	}
	if field == "parent" && expected != "" && value != "null" {
		// Restoring a former project as an ordinary parent would demote the task to a subtask.
		var project bool
		if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM tasks WHERE id=json_extract(?,'$') AND project=1 AND purged=0)`, value).Scan(&project); err != nil || !project {
			return taskEdit{}, err
		}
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
	} else if kind == "task" && field != "title" && field != "deleted" && field != "purged" && field != "done" && field != "wont" {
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
	stamp, err := writeRegister(ctx, tx, &clock, now, kind, id, field, value)
	if err != nil {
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
	} else if projection == "" {
		err = nil
	} else {
		err = projectField(ctx, tx, kind, field, projection, id, value)
	}
	if err != nil {
		return edit, err
	}
	edit.written = stamp
	return edit, nil
}

func writeClock(ctx context.Context, tx *sql.Tx) (hlc.Clock, error) {
	var schema, derived, device, last string
	if err := tx.QueryRowContext(ctx, `SELECT
		coalesce((SELECT value FROM meta WHERE key='schema_version'), ''),
		coalesce((SELECT value FROM meta WHERE key='derived_version'), ''),
		coalesce((SELECT value FROM meta WHERE key='device'), ''),
		coalesce((SELECT max(stamp) FROM fields), '')`).Scan(&schema, &derived, &device, &last); err != nil {
		return hlc.Clock{}, err
	}
	if schema != "2" || derived != "5" {
		return hlc.Clock{}, errors.New("unsupported data schema")
	}
	if !hlc.Valid("000000000000-0000-"+device) || (last != "" && !hlc.Valid(last)) {
		return hlc.Clock{}, errors.New("invalid stored clock")
	}
	return hlc.New(device, last), nil
}

func writeRegister(ctx context.Context, tx *sql.Tx, clock *hlc.Clock, now time.Time, kind, id, field, value string) (string, error) {
	stamp := clock.Tick(uint64(max(0, now.UnixMilli())))
	if !hlc.Valid(stamp) {
		return "", errors.New("clock exceeds the stamp range")
	}
	_, err := tx.ExecContext(ctx, `INSERT INTO fields(kind,id,field,value,stamp,dirty)
		VALUES(?,?,?,?,?,1)
		ON CONFLICT(kind,id,field) DO UPDATE SET value=excluded.value, stamp=excluded.stamp, dirty=1`, kind, id, field, value, stamp)
	return stamp, err
}

func projectField(ctx context.Context, tx *sql.Tx, kind, field, projection, id, value string) error {
	var projected any
	if field == "deleted" || field == "purged" || field == "project" || field == "show_done" {
		projected = strings.TrimSpace(value) == "true"
	} else if field == "repeat" || field == "spec" {
		if value != "null" {
			projected = value
		}
	} else if field == "priority" || field == "size" {
		var n int64
		if err := json.Unmarshal([]byte(value), &n); err != nil {
			return err
		}
		projected = max(0, n)
		if field == "priority" {
			projected = min(3, max(0, n))
		}
	} else if value != "null" || field == "title" || field == "notes" {
		var text string
		if err := json.Unmarshal([]byte(value), &text); err != nil {
			return err
		}
		projected = text
	}
	if field == "parent" && projected != nil {
		var cycle bool
		if err := tx.QueryRowContext(ctx, `WITH RECURSIVE ancestors(id) AS (
			SELECT ?1 UNION SELECT t.eff_parent FROM tasks t JOIN ancestors a ON t.id=a.id WHERE t.eff_parent IS NOT NULL
		) SELECT EXISTS(SELECT 1 FROM ancestors WHERE id=?2)`, projected, id).Scan(&cycle); err != nil {
			return err
		}
		if cycle {
			return errMoveCycle
		}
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
	if kind == "task" && (field == "deleted" || field == "purged" || field == "parent" || field == "list") {
		_, err := tx.ExecContext(ctx, `WITH RECURSIVE subtree(id,list,gone) AS (
			SELECT t.id, coalesce(p.eff_list,l.id,'inbox'), t.deleted OR t.purged OR coalesce(p.eff_deleted,0)
			FROM tasks t LEFT JOIN tasks p ON p.id=t.eff_parent
			LEFT JOIN lists l ON l.id=t.list_id AND l.deleted=0 WHERE t.id=?
			UNION
			SELECT t.id, s.list, t.deleted OR t.purged OR s.gone FROM tasks t JOIN subtree s ON t.eff_parent=s.id
		) UPDATE tasks SET eff_list=s.list,eff_deleted=s.gone FROM subtree s
		WHERE tasks.id=s.id AND (tasks.eff_list!=s.list OR tasks.eff_deleted!=s.gone)`, id)
		return err
	}
	return nil
}
