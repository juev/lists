package main

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"

	"github.com/juev/lists/web/internal/store"
)

var errInvalidRepeat = errors.New("invalid repeat rule")

func normalizeRepeat(ctx context.Context, tx *sql.Tx, id, raw string) (string, error) {
	var fields map[string]json.RawMessage
	if json.Unmarshal([]byte(raw), &fields) != nil {
		return "", errInvalidRepeat
	}
	for key, value := range fields {
		switch key {
		case "freq", "interval", "monthday", "nth", "nth_weekday", "count", "until":
		case "from_done":
			if string(value) == "null" {
				return "", errInvalidRepeat
			}
		case "weekdays":
			// Go accepts null as a zero integer; Rust rejects it in this array.
			if bytes.Contains(value, []byte("null")) {
				return "", errInvalidRepeat
			}
		default:
			delete(fields, key)
		}
	}
	filtered, err := json.Marshal(fields)
	if err != nil {
		return "", err
	}
	var rule store.RepeatRule
	if json.Unmarshal(filtered, &rule) != nil || rule.Interval == nil {
		return "", errInvalidRepeat
	}
	switch rule.Freq {
	case "daily", "weekly", "monthly", "yearly":
	default:
		return "", errInvalidRepeat
	}
	*rule.Interval = max(1, *rule.Interval)
	if rule.Freq == "monthly" && rule.Monthday == nil && rule.Nth == nil && !rule.FromDone {
		var date sql.NullString
		if err := tx.QueryRowContext(ctx, `SELECT coalesce(due,start) FROM tasks WHERE id=?`, id).Scan(&date); err != nil {
			return "", err
		}
		if len(date.String) >= 10 && !strings.ContainsRune(date.String[:10], 'T') {
			if day := taskMomentDay(date.String[:10]); day != 0 {
				rule.Monthday = &day
			}
		}
	}
	encoded, err := json.Marshal(rule)
	return string(encoded), err
}
