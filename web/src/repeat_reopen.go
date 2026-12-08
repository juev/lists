package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"maps"
	"slices"
	"time"

	"github.com/juev/lists/web/internal/store"
)

func reopenOccurrence(ctx context.Context, tx *sql.Tx, record store.OpenTask, now time.Time) ([]taskEdit, error) {
	if record.Done == nil {
		return nil, nil
	}
	var owner string
	var raw sql.NullString
	if err := tx.QueryRowContext(ctx, `SELECT t.log_of,f.value FROM tasks t LEFT JOIN fields f
		ON f.kind='task' AND f.id=t.id AND f.field='undo' WHERE t.id=?`, record.ID).Scan(&owner, &raw); err != nil {
		return nil, err
	}
	var undo map[string]json.RawMessage
	if !raw.Valid || json.Unmarshal([]byte(raw.String), &undo) != nil || undo == nil {
		return nil, errOccurrenceUndo
	}
	text := func(key string) *string {
		var s *string
		if json.Unmarshal(undo[key], &s) != nil {
			return nil
		}
		return s
	}
	var atNext bool
	if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM tasks WHERE id=?1 AND purged=0
		AND done IS NULL AND due IS ?2 AND start IS ?3)`, owner, text("next_due"), text("next_start")).Scan(&atNext); err != nil || !atNext {
		return nil, err
	}
	var edits []taskEdit
	write := func(id, field, value string) error {
		edit, err := writeFieldTx(ctx, tx, "task", id, field, value, "", now)
		if err == nil {
			edits = append(edits, edit)
		}
		return err
	}
	close := func(id, done, wont string) error {
		if err := write(id, "done", done); err != nil {
			return err
		}
		if wont == "null" {
			var hasWont bool
			if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM fields WHERE kind='task'
				AND id=? AND field='wont' AND value!='null')`, id).Scan(&hasWont); err != nil || !hasWont {
				return err
			}
		}
		return write(id, "wont", wont)
	}
	if err := close(record.ID, "null", "null"); err != nil {
		return nil, err
	}
	for _, field := range []string{"due", "start", "remind"} {
		value, _ := json.Marshal(text(field))
		if err := write(owner, field, string(value)); err != nil {
			return nil, err
		}
	}
	if rule := undo["repeat"]; len(rule) != 0 && rule[0] == '{' {
		var same bool
		if err := tx.QueryRowContext(ctx, `SELECT coalesce(repeat=json(?),0) FROM tasks WHERE id=?`, string(rule), owner).Scan(&same); err != nil {
			return nil, err
		}
		if !same {
			if err := write(owner, "repeat", string(rule)); err != nil {
				return nil, err
			}
		}
	}
	var subtasks map[string]json.RawMessage
	if json.Unmarshal(undo["subtasks"], &subtasks) == nil {
		for _, id := range slices.Sorted(maps.Keys(subtasks)) {
			var state struct {
				Done *string
				Wont bool
			}
			if json.Unmarshal(subtasks[id], &state) != nil || state.Done == nil {
				continue
			}
			moment, _ := json.Marshal(*state.Done)
			wont := "null"
			if state.Wont {
				wont = string(moment)
			}
			if err := close(id, string(moment), wont); err != nil {
				return nil, err
			}
		}
	}
	return edits, nil
}
