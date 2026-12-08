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

func formatTaskID(id []byte) string {
	s := hex.EncodeToString(id)
	return s[:8] + "-" + s[8:12] + "-" + s[12:16] + "-" + s[16:20] + "-" + s[20:]
}

func appendTaskPosition(last string) string {
	const digits = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
	for i := range len(last) {
		a := max(0, strings.IndexByte(digits, last[i]))
		if a < len(digits)-1 {
			return last[:i] + string(digits[(a+len(digits))/2])
		}
	}
	return last + "V"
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
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return store.OpenTask{}, nil, err
	}
	var timestamp [8]byte
	binary.BigEndian.PutUint64(timestamp[:], uint64(now.UnixMilli()))
	copy(raw[:6], timestamp[2:])
	raw[6] = raw[6]&0x0f | 0x70
	raw[8] = raw[8]&0x3f | 0x80
	id := formatTaskID(raw[:])
	if _, err := tx.ExecContext(ctx, `INSERT INTO tasks(id) VALUES(?)`, id); err != nil {
		return store.OpenTask{}, nil, err
	}
	var edits []taskEdit
	for _, field := range []struct{ key, text string }{{"title", title}, {"list", list}, {"pos", appendTaskPosition(last)}, {"parent", parent}} {
		value, _ := json.Marshal(field.text)
		edit, err := writeTaskFieldTx(ctx, tx, id, field.key, string(value), "", now)
		if err != nil {
			return store.OpenTask{}, nil, err
		}
		edit.keepOnUndo = true
		edit.deleteOnUndo = field.key == "title"
		edits = append(edits, edit)
	}
	task, err := store.Task(ctx, tx, id)
	if err != nil {
		return task, nil, err
	}
	return task, edits, tx.Commit()
}
