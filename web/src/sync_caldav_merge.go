package main

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"strings"

	"github.com/juev/lists/web/internal/caldav"
	"github.com/juev/lists/web/internal/syncwire"
)

func (s calDAVExchange) mergeObject(list, calendar, href, etag, body string, parsed *caldav.Component, remote *caldav.RemoteTask) (int, error) {
	tx, err := s.db.BeginTx(s.ctx, nil)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()
	w := registerProjector{ctx: s.ctx, tx: tx}
	var previous string
	if err := tx.QueryRowContext(s.ctx, `SELECT raw FROM caldav_items WHERE href=? AND uid=? AND problem IS NULL`,
		href, remote.UID).Scan(&previous); err != nil && !errors.Is(err, sql.ErrNoRows) {
		return 0, err
	}
	if previous == body {
		return 0, s.saveObject(w, calendar, href, remote.UID, etag, body)
	}
	if previous != "" {
		old, err := caldav.ParseCalendar(previous)
		if err == nil && caldav.Fingerprint(old) == caldav.Fingerprint(parsed) {
			// A reformatted object is not another foreign edit.
			return 0, s.saveObject(w, calendar, href, remote.UID, etag, body)
		}
	}
	reference, err := w.registers("task", remote.UID)
	if err != nil {
		return 0, err
	}
	known := len(reference.value) != 0
	var changed int
	if remote.State != nil {
		changes := appendCalDAVRegisters(nil, "task", remote.UID, remote.State.Fields)
		for id, fields := range remote.State.Attachments {
			if validCalDAVUID(id) {
				changes = appendCalDAVRegisters(changes, "attachment", id, fields)
			}
		}
		changed, err = w.mergeRegisters(changes)
		if err != nil {
			return 0, err
		}
		reference = calDAVReference(remote.State.Fields)
	}
	edits, err := s.foreignEdits(w, list, reference, remote, known)
	if err != nil {
		return 0, err
	}
	if len(edits) != 0 {
		clock, err := writeClock(s.ctx, tx)
		if err != nil {
			return 0, err
		}
		writer := importWriter{registerProjector: w, clock: clock, now: s.now}
		if err := writer.set("task", remote.UID, edits...); err != nil {
			return 0, err
		}
		if err := w.projectTask(remote.UID); err != nil {
			return 0, err
		}
		if err := w.tree(map[string]bool{remote.UID: true}, nil); err != nil {
			return 0, err
		}
	}
	if err := s.saveCalDAVBlobs(caldav.AttachmentBlobs(parsed)); err != nil {
		return 0, err
	}
	if err := s.saveObject(w, calendar, href, remote.UID, etag, body); err != nil {
		return 0, err
	}
	return changed + len(edits), nil
}

func calDAVReference(regs caldav.TaskRegisters) projectedFields {
	fields := projectedFields{value: make(map[string]json.RawMessage, len(regs))}
	for name, pair := range regs {
		fields.value[name] = pair[0]
	}
	return fields
}

func (s calDAVExchange) saveObject(w registerProjector, calendar, href, uid, etag, body string) error {
	if err := w.exec(`INSERT INTO caldav_items(href,calendar,uid,etag,raw) VALUES(?,?,?,?,?)
		ON CONFLICT(href) DO UPDATE SET calendar=excluded.calendar,uid=excluded.uid,etag=excluded.etag,
		raw=excluded.raw,synced=NULL,problem=NULL`, href, calendar, uid, etag, body); err != nil {
		return err
	}
	return w.tx.Commit()
}

func appendCalDAVRegisters(changes []syncwire.Change, kind, id string, regs caldav.TaskRegisters) []syncwire.Change {
	for field, pair := range regs {
		var stamp string
		if json.Unmarshal(pair[1], &stamp) == nil {
			changes = append(changes, syncwire.Change{Kind: kind, ID: id, Field: field, Value: []byte(pair[0]), Stamp: stamp})
		}
	}
	return changes
}

func (s calDAVExchange) foreignEdits(w registerProjector, list string, reference projectedFields, remote *caldav.RemoteTask, known bool) ([]newTaskField, error) {
	var edits []newTaskField
	if remote.Title != "" && remote.Title != reference.text("title") {
		edits = append(edits, newTaskField{"title", remote.Title})
	}
	if remote.Notes != reference.text("notes") {
		edits = append(edits, newTaskField{"notes", remote.Notes})
	}
	for _, field := range []struct {
		name  string
		value *string
	}{{"start", remote.Start}, {"due", remote.Due}, {"parent", remote.Parent}} {
		var seen string
		if field.value != nil {
			seen = *field.value
		}
		if seen != reference.text(field.name) && !(field.name == "parent" && seen == remote.UID) {
			edits = append(edits, newTaskField{field.name, field.value})
		}
	}
	if int64(remote.Priority) != min(3, max(0, reference.number("priority"))) {
		edits = append(edits, newTaskField{"priority", remote.Priority})
	}
	for _, tag := range remote.Tags {
		field := "tag:" + tag
		if !reference.flag(field) {
			edits = append(edits, newTaskField{field, true})
		}
	}
	for field := range reference.value {
		if tag, ok := strings.CutPrefix(field, "tag:"); ok && reference.flag(field) &&
			len(tag) > 0 && len(tag) <= importTagLimit && !slices.Contains(remote.Tags, tag) {
			edits = append(edits, newTaskField{field, false})
		}
	}
	var oldRule *caldav.Repeat
	_ = json.Unmarshal(reference.value["repeat"], &oldRule)
	if !remote.ForeignRR && remote.Repeat.RRule() != oldRule.RRule() {
		var repeat *caldav.Repeat
		if remote.Repeat != nil {
			actual, err := w.registers("task", remote.UID)
			if err != nil {
				return nil, err
			}
			var current *caldav.Repeat
			_ = json.Unmarshal(actual.value["repeat"], &current)
			rule := *remote.Repeat
			rule.FromDone = current != nil && current.FromDone
			repeat = &rule
		}
		edits = append(edits, newTaskField{"repeat", repeat})
	}
	placed := reference.text("list") == list
	if remote.Parent == nil {
		if remote.State == nil && known {
			if err := w.tx.QueryRowContext(w.ctx, `SELECT eff_list=? FROM tasks WHERE id=?`, list, remote.UID).Scan(&placed); err != nil {
				return nil, err
			}
		}
		if !placed {
			edits = append(edits, newTaskField{"list", list})
		}
	}
	if !known && remote.State == nil {
		var last string
		if err := w.tx.QueryRowContext(w.ctx, `SELECT coalesce(max(pos),'') FROM tasks WHERE eff_list=? AND eff_parent IS NULL`, list).Scan(&last); err != nil {
			return nil, err
		}
		edits = append(edits, newTaskField{"pos", taskPosition(last, "")})
	}
	done := reference.text("done")
	wasDone, wasWont := done != "", done != "" && done == reference.text("wont")
	switch {
	case remote.Done && !wasDone:
		if oldRule != nil || remote.Repeat != nil {
			return nil, errors.New("CalDAV foreign completion of a repeat needs recurrence reconciliation")
		}
		moment := s.now.Format("2006-01-02T15:04")
		if remote.Completed != nil {
			moment = *remote.Completed
		}
		edits = append(edits, newTaskField{"done", moment})
		if remote.Wont {
			edits = append(edits, newTaskField{"wont", moment})
		}
	case !remote.Done && wasDone:
		edits = append(edits, newTaskField{"done", nil}, newTaskField{"wont", nil})
	case wasDone && remote.Wont != wasWont:
		if remote.Wont {
			edits = append(edits, newTaskField{"wont", done})
		} else if remote.Completed == nil || *remote.Completed != done {
			edits = append(edits, newTaskField{"wont", nil})
		}
	}
	return edits, nil
}

func (s calDAVExchange) saveCalDAVBlobs(data map[string][]byte) error {
	if len(data) == 0 {
		return nil
	}
	blobs, err := attachmentBlobs(s.root)
	if err != nil {
		return err
	}
	defer blobs.Close()
	for digest, body := range data {
		if _, err := copySyncBlob(s.ctx, blobs, digest, digest, bytes.NewReader(body), uint64(len(body)),
			func() error { return checkBlobBinding(s.root, blobs) }); err != nil {
			return err
		}
	}
	return nil
}
