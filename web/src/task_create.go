package main

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/juev/lists/web/internal/store"
)

var errNestedSubtask = errors.New("a subtask has no subtasks")

type newTaskField struct {
	key   string
	value any
}

func formatTaskID(id []byte) string {
	s := hex.EncodeToString(id)
	return s[:8] + "-" + s[8:12] + "-" + s[12:16] + "-" + s[16:20] + "-" + s[20:]
}

func taskPosition(lo, hi string) string {
	const digits = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
	open := hi <= lo
	var key strings.Builder
	for i := 0; ; i++ {
		a, b := 0, len(digits)
		if i < len(lo) {
			a = max(0, strings.IndexByte(digits, lo[i]))
		}
		// An imported key consisting only of zeroes has no valid predecessor.
		open = open || i >= len(hi)
		if !open {
			b = max(0, strings.IndexByte(digits, hi[i]))
		}
		if b > a+1 {
			key.WriteByte(digits[(a+b)/2])
			return key.String()
		}
		key.WriteByte(digits[a])
		open = open || b == a+1
	}
}

func createSubtask(ctx context.Context, db *sql.DB, parent, title string, now time.Time) (store.OpenTask, []taskEdit, error) {
	title = strings.TrimSpace(title)
	if title == "" {
		return store.OpenTask{}, nil, errInvalidTitle
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return store.OpenTask{}, nil, err
	}
	defer tx.Rollback()
	return createSubtaskTx(ctx, tx, parent, title, now)
}

func createSubtaskTx(ctx context.Context, tx *sql.Tx, parent, title string, now time.Time) (store.OpenTask, []taskEdit, error) {
	var list, last string
	var nested bool
	if err := tx.QueryRowContext(ctx, `SELECT p.eff_list,
		coalesce((SELECT max(pos) FROM tasks WHERE eff_parent=p.id),''),
		p.project=0 AND EXISTS(SELECT 1 FROM tasks g WHERE g.id=p.eff_parent AND g.project=0)
		FROM tasks p WHERE p.id=? AND p.purged=0`, parent).Scan(&list, &last, &nested); err != nil {
		return store.OpenTask{}, nil, err
	}
	if nested {
		return store.OpenTask{}, nil, errNestedSubtask
	}
	return insertTask(ctx, tx, title, list, taskPosition(last, ""), parent, nil, now)
}

func createProject(ctx context.Context, db *sql.DB, title, scope string, now time.Time) (store.OpenTask, []taskEdit, error) {
	title = strings.TrimSpace(title)
	if title == "" {
		return store.OpenTask{}, nil, errInvalidTitle
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return store.OpenTask{}, nil, err
	}
	defer tx.Rollback()
	list := "inbox"
	kind, id, scoped := strings.Cut(scope, ":")
	switch {
	case scoped && kind == "list":
		list = id
	case scoped && kind == "project":
		if err := tx.QueryRowContext(ctx, `SELECT eff_list FROM tasks WHERE id=? AND purged=0`, id).Scan(&list); err != nil {
			return store.OpenTask{}, nil, err
		}
	case scope != "inbox":
		var choice, hidden sql.NullString
		if err := tx.QueryRowContext(ctx, `SELECT
			(SELECT value FROM fields WHERE kind='settings' AND id='app' AND field='new_task_list'),
			(SELECT value FROM fields WHERE kind='settings' AND id='app' AND field='inbox_hidden')`).Scan(&choice, &hidden); err != nil {
			return store.OpenTask{}, nil, err
		}
		var wanted string
		_ = json.Unmarshal([]byte(choice.String), &wanted)
		if wanted == "last" {
			wanted = ""
		}
		var hide bool
		_ = json.Unmarshal([]byte(hidden.String), &hide)
		if err := tx.QueryRowContext(ctx, `SELECT coalesce(
			(SELECT id FROM lists WHERE id=?1 AND id!='inbox' AND deleted=0 AND archived=0),
			(SELECT id FROM lists WHERE ?2 AND id!='inbox' AND deleted=0 AND archived=0 ORDER BY pos,id LIMIT 1), 'inbox')`, wanted, hide).Scan(&list); err != nil {
			return store.OpenTask{}, nil, err
		}
	}
	var last string
	if err := tx.QueryRowContext(ctx, `SELECT coalesce((SELECT max(pos) FROM tasks WHERE eff_list=l.id AND eff_parent IS NULL),'')
		FROM lists l WHERE l.id=? AND l.deleted=0`, list).Scan(&last); err != nil {
		return store.OpenTask{}, nil, err
	}
	return insertTask(ctx, tx, title, list, taskPosition(last, ""), "", []newTaskField{{"project", true}}, now)
}

func newID(now time.Time) (string, error) {
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	var timestamp [8]byte
	binary.BigEndian.PutUint64(timestamp[:], uint64(now.UnixMilli()))
	copy(raw[:6], timestamp[2:])
	raw[6] = raw[6]&0x0f | 0x70
	raw[8] = raw[8]&0x3f | 0x80
	return formatTaskID(raw[:]), nil
}

func insertTask(ctx context.Context, tx *sql.Tx, title, list, pos, parent string, extra []newTaskField, now time.Time) (store.OpenTask, []taskEdit, error) {
	task, edits, err := insertTaskTx(ctx, tx, title, list, pos, parent, extra, now)
	if err != nil {
		return task, nil, err
	}
	return task, edits, tx.Commit()
}

func insertTaskTx(ctx context.Context, tx *sql.Tx, title, list, pos, parent string, extra []newTaskField, now time.Time) (store.OpenTask, []taskEdit, error) {
	if title == "" {
		return store.OpenTask{}, nil, errInvalidTitle
	}
	id, err := newID(now)
	if err != nil {
		return store.OpenTask{}, nil, err
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO tasks(id) VALUES(?)`, id); err != nil {
		return store.OpenTask{}, nil, err
	}
	fields := append([]newTaskField{{"title", title}, {"list", list}, {"pos", pos}}, extra...)
	if parent != "" {
		fields = append(fields, newTaskField{"parent", parent})
	}
	edits := make([]taskEdit, 0, len(fields))
	for _, field := range fields {
		value, err := json.Marshal(field.value)
		if err != nil {
			return store.OpenTask{}, nil, err
		}
		edit, err := writeFieldTx(ctx, tx, "task", id, field.key, string(value), "", now)
		if err != nil {
			return store.OpenTask{}, nil, err
		}
		edit.keepOnUndo = true
		edit.deleteOnUndo = field.key == "title"
		edits = append(edits, edit)
	}
	task, err := store.Task(ctx, tx, id)
	return task, edits, err
}
