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
	if len(edits) == 0 {
		return nil
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO tasks(id) VALUES (?) ON CONFLICT(id) DO NOTHING`, id); err != nil {
		return err
	}
	return applyTaskWrites(ctx, tx, nil, now, func(*sql.Tx) ([]taskWrite, error) {
		return []taskWrite{{id, edits}}, nil
	})
}

func validCalDAVUID(id string) bool {
	return registers.ValidKey(id) && !strings.ContainsFunc(id, unicode.IsControl)
}

// applyCalDAVTaskRegisters merges only the private task registers, not foreign edits or attachments.
func applyCalDAVTaskRegisters(ctx context.Context, tx *sql.Tx, remote *caldav.RemoteTask) (int, error) {
	if remote == nil || remote.State == nil {
		return 0, nil
	}
	id := remote.UID
	if !validCalDAVUID(id) {
		return 0, errors.New("invalid CalDAV task UID")
	}
	count := 0
	for field, pair := range remote.State.Fields {
		var stamp string
		if err := json.Unmarshal(pair[1], &stamp); err != nil {
			return 0, err
		}
		changed, err := registers.Apply(ctx, tx, registers.Change{Kind: "task", ID: id, Field: field, Value: pair[0], Stamp: stamp}, false)
		if err != nil {
			return 0, err
		}
		if changed {
			count++
		}
	}
	if count != 0 {
		if err := materializeEntity(ctx, tx, "task", id); err != nil {
			return 0, err
		}
		if err := rebuildTree(ctx, tx); err != nil {
			return 0, err
		}
	}
	return count, nil
}
