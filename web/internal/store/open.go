package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"strings"
)

type OpenTask struct {
	ID             string      `json:"id"`
	ListID         string      `json:"list"`
	ParentID       *string     `json:"parent"`
	ParentTitle    *string     `json:"parentTitle"`
	Title          string      `json:"title"`
	Notes          string      `json:"notes"`
	Start          *string     `json:"start"`
	Due            *string     `json:"due"`
	EffectiveStart *string     `json:"effectiveStart"`
	EffectiveDue   *string     `json:"effectiveDue"`
	Priority       int64       `json:"priority"`
	Tags           []string    `json:"tags"`
	Repeat         *RepeatRule `json:"repeat"`
	Remind         *string     `json:"remind"`
	Done           *string     `json:"done"`
	Wont           bool        `json:"wont"`
	Deleted        bool        `json:"deleted"`
	Log            bool        `json:"log"`
	Undoable       bool        `json:"undoable"`
	Project        bool        `json:"project"`
	Subtasks       uint32      `json:"subtasks"`
	SubtasksDone   uint32      `json:"subtasksDone"`
	Attachments    uint32      `json:"attachments"`
}

func (t OpenTask) DueText() string {
	if t.Due == nil {
		return ""
	}
	return *t.Due
}

type RepeatRule struct {
	Freq       string   `json:"freq"`
	Interval   *uint32  `json:"interval"`
	Weekdays   []uint32 `json:"weekdays,omitempty"`
	Monthday   *uint32  `json:"monthday,omitempty"`
	Nth        *int32   `json:"nth,omitempty"`
	NthWeekday *uint32  `json:"nth_weekday,omitempty"`
	FromDone   bool     `json:"from_done"`
	Count      *uint32  `json:"count,omitempty"`
	Until      *string  `json:"until,omitempty"`
}

// OpenTasks lists unfinished top-level tasks in Lists' manual order.
func OpenTasks(ctx context.Context, db *sql.DB) ([]OpenTask, error) {
	return queryTasks(ctx, db, allTaskTail, "", "", "", "")
}

const CompletedPredicate = `t.eff_deleted=0 AND t.done IS NOT NULL AND (t.eff_parent IS NULL OR t.log_of IS NOT NULL)`
const TrashPredicate = `t.deleted=1 AND t.purged=0`

func CompletedTasks(ctx context.Context, db *sql.DB, wontOnly bool) ([]OpenTask, error) {
	return queryTasks(ctx, db, `WHERE `+CompletedPredicate+`
		AND (NOT ?1 OR t.wont=1)
		ORDER BY t.done DESC, t.id`, wontOnly)
}

func TrashTasks(ctx context.Context, db *sql.DB) ([]OpenTask, error) {
	return queryTasks(ctx, db, `WHERE `+TrashPredicate+` ORDER BY t.title, t.id`)
}

type taskQuerier interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}

const (
	notArchived      = `t.eff_list NOT IN (SELECT id FROM lists WHERE archived=1)`
	recentCompletion = `(?1 != '' AND substr(t.done_stamp,1,12) BETWEEN ?1 AND ?2 AND t.done BETWEEN ?3 AND ?4)`
	effectiveDue     = `coalesce(t.due, p.due)`
	effectiveStart   = `(CASE WHEN t.start IS NULL AND ` + effectiveDue + ` IS NULL THEN NULL
			ELSE max(coalesce(t.start,p.start), coalesce(p.start,t.start)) END)`
	effectiveDate = `coalesce(` + effectiveDue + `, ` + effectiveStart + `)`
)

const allTaskTail = `WHERE t.eff_deleted=0 AND t.eff_parent IS NULL AND t.project=0
		AND ` + notArchived + `
		AND ((t.done IS NULL AND t.log_of IS NULL) OR
			(` + recentCompletion + `
			AND (t.log_of IS NULL OR NOT EXISTS (SELECT 1 FROM tasks o WHERE o.id=t.log_of AND o.eff_parent IS NOT NULL))))
		ORDER BY t.eff_list != 'inbox', (SELECT pos FROM lists WHERE id=t.eff_list), t.eff_list, t.pos, t.id`

func queryTasks(ctx context.Context, db taskQuerier, tail string, args ...any) ([]OpenTask, error) {
	rows, err := db.QueryContext(ctx, `SELECT t.id, t.eff_list, t.title, t.notes, t.start, t.due,
		t.priority, t.repeat, t.remind, t.done, t.wont, t.deleted, t.log_of IS NOT NULL,
		(SELECT count(*) FROM tasks c WHERE c.eff_parent=t.id AND c.deleted=0 AND c.purged=0 AND c.wont=0),
		(SELECT count(*) FROM tasks c WHERE c.eff_parent=t.id AND c.deleted=0 AND c.purged=0 AND c.wont=0 AND c.done IS NOT NULL),
		(SELECT count(*) FROM attachments a WHERE a.task_id=t.id AND a.deleted=0),
		(SELECT group_concat(tag, char(31)) FROM (SELECT tag FROM task_tags WHERE task_id=t.id ORDER BY tag)),
		CASE WHEN t.log_of IS NULL OR t.done IS NULL THEN 0 ELSE EXISTS (
			SELECT 1 FROM fields f, tasks o
			WHERE f.kind='task' AND f.id=t.id AND f.field='undo' AND o.id=t.log_of AND o.purged=0 AND o.done IS NULL
			AND CASE WHEN json_valid(f.value) AND json_type(f.value)='object'
				THEN o.due IS json_extract(f.value,'$.next_due') AND o.start IS json_extract(f.value,'$.next_start')
				ELSE 0 END) END,
		t.eff_parent, parent.title, t.project, `+effectiveDue+`, `+effectiveStart+`
		FROM tasks t LEFT JOIN tasks parent ON parent.id=t.eff_parent
		LEFT JOIN tasks p ON p.id=t.eff_parent AND p.project=1 AND p.eff_parent IS NULL `+tail, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	tasks := []OpenTask{}
	for rows.Next() {
		var task OpenTask
		var rule, tags sql.NullString
		if err := rows.Scan(&task.ID, &task.ListID, &task.Title, &task.Notes, &task.Start, &task.Due,
			&task.Priority, &rule, &task.Remind, &task.Done, &task.Wont, &task.Deleted, &task.Log,
			&task.Subtasks, &task.SubtasksDone, &task.Attachments, &tags, &task.Undoable,
			&task.ParentID, &task.ParentTitle, &task.Project, &task.EffectiveDue, &task.EffectiveStart); err != nil {
			return nil, err
		}

		if task.Priority < 1 || task.Priority > 3 {
			task.Priority = 0
		}
		task.Tags = []string{}
		if tags.Valid {
			task.Tags = strings.Split(tags.String, "\x1f")
		}
		if rule.Valid {
			task.Repeat = parseStoredRepeat(rule.String)
		}
		tasks = append(tasks, task)
	}
	return tasks, rows.Err()
}

// parseStoredRepeat reads a stored rule the way the reference's serde does:
// freq and interval are required, every other field has a default, and null is
// not a value where serde holds one. A rule that is not one leaves the task
// without a repeat.
func parseStoredRepeat(raw string) *RepeatRule {
	var rule RepeatRule
	if err := json.Unmarshal([]byte(raw), &rule); err != nil || rule.Interval == nil {
		return nil
	}
	switch rule.Freq {
	case "daily", "weekly", "monthly", "yearly":
	default:
		return nil
	}
	// encoding/json takes null for a zero bool or an empty slice; serde does
	// not, and the whole rule is lost.
	var fields struct {
		Weekdays json.RawMessage `json:"weekdays"`
		FromDone json.RawMessage `json:"from_done"`
	}
	if json.Unmarshal([]byte(raw), &fields) != nil {
		return nil
	}
	if isJSONNull(fields.Weekdays) || isJSONNull(fields.FromDone) {
		return nil
	}
	// A null element is no u32 for serde either, while encoding/json turns it
	// into a zero weekday.
	if fields.Weekdays != nil {
		var days []*uint32
		if json.Unmarshal(fields.Weekdays, &days) != nil {
			return nil
		}
		for _, day := range days {
			if day == nil {
				return nil
			}
		}
	}
	return &rule
}

func isJSONNull(raw json.RawMessage) bool {
	return raw != nil && string(raw) == "null"
}
