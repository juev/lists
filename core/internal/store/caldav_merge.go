package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"
	"unicode"

	"github.com/juev/lists/core/internal/caldav"
	"github.com/juev/lists/core/internal/ordering"
	"github.com/juev/lists/core/internal/registers"
)

func mergeCalDAVTaskFields(ctx context.Context, tx *sql.Tx, list string, remote *caldav.RemoteTask, now time.Time) error {
	if remote == nil {
		return nil
	}
	id := remote.UID
	if !validCalDAVUID(id) {
		return errors.New("invalid CalDAV task UID")
	}
	var reference storedFields
	if remote.State != nil {
		if _, err := applyCalDAVTaskRegisters(ctx, tx, remote); err != nil {
			return err
		}
		reference = make(storedFields, len(remote.State.Fields))
		for key, pair := range remote.State.Fields {
			reference[key] = storedField{value: string(pair[0])}
		}
	} else {
		var err error
		if reference, err = loadFields(ctx, tx, "task", id); err != nil {
			return err
		}
	}
	var edits []taskField
	if remote.Title != "" && remote.Title != reference.text("title") {
		edits = append(edits, taskField{"title", remote.Title})
	}
	if remote.Notes != reference.text("notes") {
		edits = append(edits, taskField{"notes", remote.Notes})
	}
	for _, field := range []struct {
		name  string
		value *string
	}{{"start", remote.Start}, {"due", remote.Due}, {"parent", remote.Parent}} {
		seen := ""
		if field.value != nil {
			seen = *field.value
		}
		if seen != reference.text(field.name) && !(field.name == "parent" && seen == id) {
			edits = append(edits, taskField{field.name, field.value})
		}
	}
	if int64(remote.Priority) != min(3, max(0, reference.integer("priority"))) {
		edits = append(edits, taskField{"priority", remote.Priority})
	}
	for _, name := range remote.Tags {
		if key, err := registers.TagField(name, false); err == nil && !reference.flag(key) {
			edits = append(edits, taskField{key, true})
		}
	}
	for key := range reference {
		if tag, ok := strings.CutPrefix(key, "tag:"); ok && tag != "" && registers.ValidKey(key) && reference.flag(key) {
			if _, found := slices.BinarySearch(remote.Tags, tag); !found {
				edits = append(edits, taskField{key, false})
			}
		}
	}
	if !remote.ForeignRR {
		var previous *caldav.Repeat
		if json.Unmarshal([]byte(reference["repeat"].value), &previous) != nil {
			previous = nil
		}
		if remote.Repeat.RRule() != previous.RRule() {
			var next *caldav.Repeat
			if remote.Repeat != nil {
				var currentJSON string
				if err := tx.QueryRowContext(ctx, `SELECT coalesce((SELECT value FROM fields WHERE kind='task' AND id=? AND field='repeat'),'null')`, id).Scan(&currentJSON); err != nil {
					return err
				}
				var current *caldav.Repeat
				rule := *remote.Repeat
				rule.FromDone = json.Unmarshal([]byte(currentJSON), &current) == nil && current != nil && current.FromDone
				next = &rule
			}
			edits = append(edits, taskField{"repeat", next})
		}
	}
	if remote.Parent == nil {
		placed := reference.text("list") == list
		if remote.State == nil && len(reference) != 0 {
			if err := tx.QueryRowContext(ctx, `SELECT eff_list=? FROM tasks WHERE id=?`, list, id).Scan(&placed); err != nil && !errors.Is(err, sql.ErrNoRows) {
				return err
			}
		}
		if !placed {
			edits = append(edits, taskField{"list", list})
		}
	}
	if len(reference) == 0 && remote.State == nil {
		var last sql.NullString
		if err := tx.QueryRowContext(ctx, `SELECT max(pos) FROM tasks WHERE eff_list=? AND eff_parent IS NULL`, list).Scan(&last); err != nil {
			return err
		}
		edits = append(edits, taskField{"pos", ordering.Between(last.String, "")})
	}
	if len(edits) != 0 {
		if _, err := tx.ExecContext(ctx, `INSERT INTO tasks(id) VALUES (?) ON CONFLICT(id) DO NOTHING`, id); err != nil {
			return err
		}
		if err := applyTaskWrites(ctx, tx, nil, now, func(*sql.Tx) ([]taskWrite, error) {
			return []taskWrite{{id, edits}}, nil
		}); err != nil {
			return err
		}
	}
	closed := reference.text("done")
	if remote.Done == (closed != "") && remote.Wont == (closed != "" && closed == reference.text("wont")) {
		return nil
	}
	return applyTaskWrites(ctx, tx, nil, now, func(tx *sql.Tx) ([]taskWrite, error) {
		if !remote.Done {
			var hadWont bool
			if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM fields WHERE kind='task' AND id=? AND field='wont' AND value!='null')`, id).Scan(&hadWont); err != nil {
				return nil, err
			}
			return []taskWrite{{id, reopenFields(hadWont)}}, nil
		}
		if closed != "" {
			var done sql.NullString
			if err := tx.QueryRowContext(ctx, `SELECT done FROM tasks WHERE id=?`, id).Scan(&done); err != nil {
				return nil, err
			}
			// An older client writes COMPLETED with the same moment but does not know CANCELLED.
			if !done.Valid || !remote.Wont && remote.Completed != nil && *remote.Completed == done.String {
				return nil, nil
			}
			var wont any
			if remote.Wont {
				wont = done.String
			}
			return []taskWrite{{id, []taskField{{"wont", wont}}}}, nil
		}
		var recurring bool
		if err := tx.QueryRowContext(ctx, `SELECT done IS NULL AND repeat IS NOT NULL AND purged=0 FROM tasks WHERE id=?`, id).Scan(&recurring); err != nil {
			return nil, err
		}
		if recurring {
			return prepareTaskClosure(ctx, tx, id, remote.Wont, now)
		}
		moment := now.Format("2006-01-02T15:04")
		if remote.Completed != nil {
			moment = *remote.Completed
		}
		return []taskWrite{{id, closeFields(moment, remote.Wont, false)}}, nil
	})
}

func validCalDAVUID(id string) bool {
	return registers.ValidKey(id) && !strings.ContainsFunc(id, unicode.IsControl)
}

// applyCalDAVTaskRegisters applies the private state before comparing foreign properties.
func applyCalDAVTaskRegisters(ctx context.Context, tx *sql.Tx, remote *caldav.RemoteTask) (int, error) {
	if remote == nil || remote.State == nil {
		return 0, nil
	}
	id := remote.UID
	if !validCalDAVUID(id) {
		return 0, errors.New("invalid CalDAV task UID")
	}
	count, err := applyCalDAVRegisters(ctx, tx, "task", id, remote.State.Fields)
	if err != nil {
		return 0, err
	}
	if count != 0 {
		if err := rebuildTree(ctx, tx); err != nil {
			return 0, err
		}
	}
	for id, fields := range remote.State.Attachments {
		if validCalDAVUID(id) {
			changed, err := applyCalDAVRegisters(ctx, tx, "attachment", id, fields)
			if err != nil {
				return 0, err
			}
			count += changed
		}
	}
	return count, nil
}

func applyCalDAVRegisters(ctx context.Context, tx *sql.Tx, kind, id string, fields caldav.TaskRegisters) (int, error) {
	count := 0
	for field, pair := range fields {
		var stamp string
		if err := json.Unmarshal(pair[1], &stamp); err != nil {
			return 0, err
		}
		changed, err := registers.Apply(ctx, tx, registers.Change{Kind: kind, ID: id, Field: field, Value: pair[0], Stamp: stamp}, false)
		if err != nil {
			return 0, err
		}
		if changed {
			count++
		}
	}
	if count != 0 {
		return count, materializeEntity(ctx, tx, kind, id)
	}
	return 0, nil
}
