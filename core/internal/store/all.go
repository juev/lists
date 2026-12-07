package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
)

// AllTasks returns the basic task rows of the All scope at the supplied local time.
func AllTasks(ctx context.Context, db *sql.DB, now time.Time) ([]OpenTask, error) {
	tx, err := db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var setting string
	err = tx.QueryRowContext(ctx, `SELECT value FROM fields WHERE kind='settings' AND id='app' AND field='keep_done'`).Scan(&setting)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	return taskRows(ctx, tx, completionWindow(setting, now))
}

func completionWindow(setting string, now time.Time) [4]string {
	const moment = "2006-01-02T15:04"
	const maxSeconds = 24 * 60 * 60
	var text string
	seconds := uint64(5)
	var from, until, first, last time.Time
	if err := json.Unmarshal([]byte(setting), &text); err == nil && text != "" {
		if text == "day" {
			from = time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, now.Location())
			end := from.AddDate(0, 0, 1)
			until = end.Add(-time.Millisecond)
			first, last = from, end.Add(-time.Minute)
		} else if raw, ok := strings.CutSuffix(text, "s"); ok {
			if n, err := strconv.ParseUint(strings.TrimPrefix(raw, "+"), 10, 32); err == nil {
				seconds = min(n, maxSeconds)
			}
		}
	} else if n, err := strconv.ParseUint(strings.TrimSpace(setting), 10, 64); err == nil && json.Valid([]byte(setting)) {
		seconds = min(n, maxSeconds/60) * 60
	}
	if from.IsZero() {
		if seconds == 0 {
			return [4]string{}
		}
		span := time.Duration(seconds) * time.Second
		from, until = now.Add(-span), now.Add(span)
		// The completion value is civil time even when the stamp crosses DST.
		civil := time.Date(now.Year(), now.Month(), now.Day(), now.Hour(), now.Minute(), now.Second(), now.Nanosecond(), time.UTC)
		first, last = civil.Add(-span-time.Minute), civil.Add(span+time.Minute)
	}
	return [4]string{fmt.Sprintf("%012x", max(0, from.UnixMilli())), fmt.Sprintf("%012x", max(0, until.UnixMilli())), first.Format(moment), last.Format(moment)}
}
