package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"maps"
	"slices"
	"strings"

	"github.com/juev/lists/web/internal/store"
)

const maxRegisterKeyBytes = 200 // S51

// Imports and sync can overwrite an entire entity. They project its final
// registers together before recalculating the effective task tree.
type registerProjector struct {
	ctx context.Context
	tx  *sql.Tx
}

func (w registerProjector) exec(query string, args ...any) error {
	_, err := w.tx.ExecContext(w.ctx, query, args...)
	return err
}

type projectedFields struct {
	value map[string]json.RawMessage
	stamp map[string]string
}

func (w registerProjector) registers(kind, id string) (projectedFields, error) {
	r := projectedFields{value: map[string]json.RawMessage{}, stamp: map[string]string{}}
	rows, err := w.tx.QueryContext(w.ctx, `SELECT field,value,stamp FROM fields WHERE kind=? AND id=?`, kind, id)
	if err != nil {
		return r, err
	}
	defer rows.Close()
	for rows.Next() {
		var field, value, stamp string
		if err := rows.Scan(&field, &value, &stamp); err != nil {
			return r, err
		}
		r.value[field], r.stamp[field] = json.RawMessage(value), stamp
	}
	return r, rows.Err()
}

func (r projectedFields) text(field string) string {
	var text string
	if json.Unmarshal(r.value[field], &text) != nil {
		return ""
	}
	return text
}

func (r projectedFields) nullable(field string) any {
	if text := r.text(field); text != "" {
		return text
	}
	return nil
}

func (r projectedFields) flag(field string) bool {
	return strings.TrimSpace(string(r.value[field])) == "true"
}

func (r projectedFields) number(field string) int64 {
	var n int64
	if json.Unmarshal(r.value[field], &n) != nil {
		return 0
	}
	return n
}

func (r projectedFields) object(field string) any {
	raw := r.value[field]
	if json.Valid(raw) && strings.HasPrefix(strings.TrimSpace(string(raw)), "{") {
		return string(raw)
	}
	return nil
}

func (w registerProjector) projectList(id string) error {
	r, err := w.registers("list", id)
	if err != nil {
		return err
	}
	sort := r.text("sort")
	if sort == "" {
		sort = "manual"
	}
	return w.exec(`INSERT INTO lists(id,name,color,icon,sort,show_done,default_priority,default_due,pos,archived,deleted)
		VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,color=excluded.color,icon=excluded.icon,
		sort=excluded.sort,show_done=excluded.show_done,default_priority=excluded.default_priority,default_due=excluded.default_due,
		pos=excluded.pos,archived=excluded.archived,deleted=excluded.deleted`,
		id, r.text("name"), r.text("color"), r.text("icon"), sort, r.flag("show_done"), r.number("default_priority"),
		r.flag("default_due"), r.text("pos"), id != "inbox" && r.flag("archived"), id != "inbox" && r.flag("deleted"))
}

func (w registerProjector) projectFilter(id string) error {
	r, err := w.registers("filter", id)
	if err != nil {
		return err
	}
	return w.exec(`INSERT INTO filters(id,name,spec,pos,deleted) VALUES(?,?,coalesce(?,'{}'),?,?)
		ON CONFLICT(id) DO UPDATE SET name=excluded.name,spec=excluded.spec,pos=excluded.pos,deleted=excluded.deleted`,
		id, r.text("name"), r.object("spec"), r.text("pos"), r.flag("deleted"))
}

func (w registerProjector) projectTask(id string) error {
	r, err := w.registers("task", id)
	if err != nil {
		return err
	}
	list := r.text("list")
	if list == "" {
		list = "inbox"
	}
	done := r.nullable("done")
	if err := w.exec(`INSERT INTO tasks(id,list_id,parent_id,parent_stamp,title,notes,start,due,priority,repeat,remind,pos,done,deleted,purged,log_of,project,done_stamp,wont)
		VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
		list_id=excluded.list_id,parent_id=excluded.parent_id,parent_stamp=excluded.parent_stamp,title=excluded.title,notes=excluded.notes,
		start=excluded.start,due=excluded.due,priority=excluded.priority,repeat=excluded.repeat,remind=excluded.remind,pos=excluded.pos,
		done=excluded.done,deleted=excluded.deleted,purged=excluded.purged,log_of=excluded.log_of,project=excluded.project,
		done_stamp=excluded.done_stamp,wont=excluded.wont`, id, list, r.nullable("parent"), r.stamp["parent"], r.text("title"), r.text("notes"),
		r.nullable("start"), r.nullable("due"), min(3, max(0, r.number("priority"))), r.object("repeat"), r.nullable("remind"),
		r.text("pos"), done, r.flag("deleted"), r.flag("purged"), r.nullable("log_of"), r.flag("project"), r.stamp["done"], done != nil && r.nullable("wont") == done); err != nil {
		return err
	}
	if err := w.exec(`DELETE FROM task_tags WHERE task_id=?`, id); err != nil {
		return err
	}
	for _, field := range slices.Sorted(maps.Keys(r.value)) {
		if tag, ok := strings.CutPrefix(field, "tag:"); ok && len(tag) != 0 && len(tag) <= importTagLimit && r.flag(field) {
			if err := w.exec(`INSERT INTO task_tags(task_id,tag) VALUES(?,?)`, id, tag); err != nil {
				return err
			}
		}
	}
	return nil
}

func (w registerProjector) projectAttachment(id string) error {
	r, err := w.registers("attachment", id)
	if err != nil {
		return err
	}
	digest := r.text("sha256")
	if !store.ValidBlobDigest(digest) {
		digest = ""
	}
	return w.exec(`INSERT INTO attachments(id,task_id,name,mime,size,sha256,deleted) VALUES(?,?,?,?,?,?,?)
		ON CONFLICT(id) DO UPDATE SET task_id=excluded.task_id,name=excluded.name,mime=excluded.mime,
		size=excluded.size,sha256=excluded.sha256,deleted=excluded.deleted`,
		id, r.text("task"), r.text("name"), r.text("mime"), max(0, r.number("size")), digest, r.flag("deleted"))
}
