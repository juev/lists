package main

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"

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
	var before *caldav.RemoteTask
	if previous != "" {
		old, err := caldav.ParseCalendar(previous)
		if err == nil {
			if caldav.Fingerprint(old) == caldav.Fingerprint(parsed) {
				// A reformatted object is not another foreign edit.
				return 0, s.saveObject(w, calendar, href, remote.UID, etag, body)
			}
			before = caldav.ReadTask(old, s.now.Location())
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
	// The cached body and the history commit together. A 412 can bring back
	// the same completed occurrence with other edits still to merge.
	replayed := replayedCalDAVCompletion(before, remote)
	edits, err := s.foreignEdits(w, list, reference, remote, before, known, replayed)
	if err != nil {
		return 0, err
	}
	if len(edits) != 0 || remote.Done || replayed || reference.text("done") != "" {
		clock, err := writeClock(s.ctx, tx)
		if err != nil {
			return 0, err
		}
		writer := importWriter{registerProjector: w, clock: clock, now: s.now}
		if len(edits) != 0 {
			if err := writeCalDAVTaskFields(&writer, remote.UID, edits); err != nil {
				return 0, err
			}
		}
		n, err := s.reconcileCalDAVClose(&writer, remote, reference, replayed)
		if err != nil {
			return 0, err
		}
		changed += n
	}
	if err := s.saveCalDAVBlobs(caldav.AttachmentBlobs(parsed)); err != nil {
		return 0, err
	}
	if err := s.saveObject(w, calendar, href, remote.UID, etag, body); err != nil {
		return 0, err
	}
	return changed + len(edits), nil
}

func writeCalDAVTaskFields(w *importWriter, id string, edits []newTaskField) error {
	if err := w.set("task", id, edits...); err != nil {
		return err
	}
	if err := w.projectTask(id); err != nil {
		return err
	}
	return w.tree(map[string]bool{id: true}, nil)
}

func (s calDAVExchange) reconcileCalDAVClose(w *importWriter, remote *caldav.RemoteTask, reference projectedFields, replayed bool) (int, error) {
	id := remote.UID
	if replayed && reference.text("done") == "" {
		record, err := s.completedCalDAVOccurrence(w, remote)
		if err != nil {
			return 0, err
		}
		if record != "" {
			if !remote.Done {
				return 0, nil // The repeating task is already open at the next occurrence.
			}
			id = record
		}
		reference, err = w.registers("task", id)
		if err != nil {
			return 0, err
		}
	}
	if edits := calDAVCloseEdits(remote, reference); len(edits) != 0 {
		return len(edits), writeCalDAVTaskFields(w, id, edits)
	}
	if remote.Done && reference.text("done") == "" && !replayed {
		return s.completeCalDAVTask(w, remote)
	}
	return 0, nil
}

func (s calDAVExchange) completeCalDAVTask(w *importWriter, remote *caldav.RemoteTask) (int, error) {
	var repeat, open bool
	if err := w.tx.QueryRowContext(s.ctx, `SELECT repeat IS NOT NULL, done IS NULL FROM tasks WHERE id=? AND purged=0`,
		remote.UID).Scan(&repeat, &open); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return 0, nil
		}
		return 0, err
	}
	if repeat {
		record, err := s.completedCalDAVOccurrence(w, remote)
		if err != nil || record != "" {
			return 0, err
		}
		if open {
			op := "complete"
			if remote.Wont {
				op = "wontDo"
			}
			_, edits, err := changeTaskCompletionTx(s.ctx, w.tx, remote.UID, op, s.now)
			return len(edits), err
		}
	}
	moment := s.now.Format("2006-01-02T15:04")
	if remote.Completed != nil {
		moment = *remote.Completed
	}
	edits := []newTaskField{{"done", moment}}
	if remote.Wont {
		edits = append(edits, newTaskField{"wont", moment})
	}
	return len(edits), writeCalDAVTaskFields(w, remote.UID, edits)
}

func (s calDAVExchange) completedCalDAVOccurrence(w *importWriter, remote *caldav.RemoteTask) (string, error) {
	from := calDAVRepeatDate(remote)
	if from.IsZero() {
		from = s.now
	}
	var record string
	err := w.tx.QueryRowContext(s.ctx, `SELECT id FROM tasks WHERE id=? AND log_of=? AND done IS NOT NULL`,
		occurrenceID(remote.UID, from), remote.UID).Scan(&record)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return record, err
}

func replayedCalDAVCompletion(before, remote *caldav.RemoteTask) bool {
	if before == nil || !before.Done || !calDAVRepeatDate(before).Equal(calDAVRepeatDate(remote)) {
		return false
	}
	// A newer private done register can record a reopen that happened before
	// the foreign completion. Treat that completion as a new transition.
	stamp := func(task *caldav.RemoteTask) string {
		if task.State == nil {
			return ""
		}
		return string(task.State.Fields["done"][1])
	}
	return stamp(remote) <= stamp(before)
}

func calDAVRepeatDate(task *caldav.RemoteTask) time.Time {
	date := task.Due
	if date == nil {
		date = task.Start
	}
	day, _ := splitOccurrenceDate(calDAVText(date))
	return day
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

func (s calDAVExchange) foreignEdits(w registerProjector, list string, reference projectedFields, remote, before *caldav.RemoteTask, known, replayed bool) ([]newTaskField, error) {
	var edits []newTaskField
	if remote.Title != "" && remote.Title != reference.text("title") {
		edits = append(edits, newTaskField{"title", remote.Title})
	}
	if remote.Notes != reference.text("notes") {
		edits = append(edits, newTaskField{"notes", remote.Notes})
	}
	start, due := reference.text("start"), reference.text("due")
	var oldRule *caldav.Repeat
	_ = json.Unmarshal(reference.value["repeat"], &oldRule)
	// In a retry the task may already have advanced past a foreign date edit.
	// Use the last accepted properties only if no newer private state replaced them.
	usePrevious := func(field string) bool {
		return before != nil && (remote.State == nil || replayed && before.State != nil &&
			bytes.Equal(before.State.Fields[field][1], remote.State.Fields[field][1]))
	}
	if usePrevious("start") {
		start = calDAVText(before.Start)
	}
	if usePrevious("due") {
		due = calDAVText(before.Due)
	}
	if usePrevious("repeat") && !before.ForeignRR {
		oldRule = before.Repeat
	}
	for _, field := range []struct {
		name  string
		value *string
		base  string
	}{{"start", remote.Start, start}, {"due", remote.Due, due}, {"parent", remote.Parent, reference.text("parent")}} {
		seen := calDAVText(field.value)
		if seen != field.base && !(field.name == "parent" && seen == remote.UID) {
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
	return edits, nil
}

func calDAVCloseEdits(remote *caldav.RemoteTask, reference projectedFields) []newTaskField {
	done := reference.text("done")
	if done == "" {
		return nil
	}
	if !remote.Done {
		return []newTaskField{{"done", nil}, {"wont", nil}}
	}
	wasWont := done == reference.text("wont")
	if remote.Wont && !wasWont {
		return []newTaskField{{"wont", done}}
	}
	if wasWont && !remote.Wont && calDAVText(remote.Completed) != done {
		return []newTaskField{{"wont", nil}}
	}
	return nil
}

func calDAVText(value *string) string {
	if value == nil {
		return ""
	}
	return *value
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
