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

	"golang.org/x/text/cases"
	"golang.org/x/text/language"
)

// AllTasks returns the task rows of the All scope at the supplied local time.
func AllTasks(ctx context.Context, db *sql.DB, now time.Time) ([]OpenTask, error) {
	return queryActiveTasks(ctx, db, now, allTaskTail)
}

func UpcomingTasks(ctx context.Context, db *sql.DB, now time.Time) ([]OpenTask, error) {
	return queryActiveTasks(ctx, db, now, `WHERE t.eff_deleted=0 AND `+notArchived+`
		AND NOT (t.project=1 AND t.eff_parent IS NULL)
		AND ((t.done IS NULL AND t.log_of IS NULL) OR `+recentCompletion+`)
		AND (substr(`+effectiveDate+`, 1, 10)>?5 OR substr(`+effectiveStart+`, 1, 10)>?5)
		ORDER BY `+effectiveDate+`, t.priority DESC, t.pos, t.id`, now.Format("2006-01-02"))
}

func ProjectTasks(ctx context.Context, db *sql.DB, now time.Time, id string) ([]OpenTask, error) {
	return queryActiveTasks(ctx, db, now, `WHERE (t.eff_parent=?5 AND t.deleted=0 AND t.purged=0)
		OR (t.eff_deleted=0 AND `+recentCompletion+` AND t.log_of IN (SELECT id FROM tasks WHERE eff_parent=?5))
		ORDER BY (t.done IS NOT NULL AND NOT `+recentCompletion+`), t.pos, t.id`, id)
}

func TagTasks(ctx context.Context, db *sql.DB, now time.Time, name string) ([]OpenTask, error) {
	tag := cases.Lower(language.Und).String(strings.TrimLeft(strings.TrimSpace(name), "#"))
	return queryActiveTasks(ctx, db, now, `WHERE t.eff_deleted=0 AND `+notArchived+`
		AND NOT (t.project=1 AND t.eff_parent IS NULL)
		AND ((t.done IS NULL AND t.log_of IS NULL) OR `+recentCompletion+`)
		AND EXISTS (SELECT 1 FROM task_tags g WHERE g.task_id=t.id AND g.tag=?5)
		ORDER BY t.priority DESC, `+effectiveDate+` IS NULL, `+effectiveDate+`, t.pos, t.id`, tag)
}

func queryActiveTasks(ctx context.Context, db *sql.DB, now time.Time, tail string, args ...any) ([]OpenTask, error) {
	tx, err := db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	window, err := taskCompletionWindow(ctx, tx, now)
	if err != nil {
		return nil, err
	}
	return queryTasks(ctx, tx, tail, append([]any{window[0], window[1], window[2], window[3]}, args...)...)
}

func taskCompletionWindow(ctx context.Context, tx *sql.Tx, now time.Time) ([4]string, error) {
	setting, err := keepDoneSetting(ctx, tx)
	return completionWindow(setting, now), err
}

func keepDoneSetting(ctx context.Context, tx *sql.Tx) (string, error) {
	var setting string
	err := tx.QueryRowContext(ctx, `SELECT value FROM fields WHERE kind='settings' AND id='app' AND field='keep_done'`).Scan(&setting)
	if errors.Is(err, sql.ErrNoRows) {
		err = nil
	}
	return setting, err
}

func keepDoneValue(setting string) (seconds uint64, allDay bool) {
	const maxSeconds = 24 * 60 * 60
	var text string
	if err := json.Unmarshal([]byte(setting), &text); err == nil && text != "" {
		if text == "day" {
			return 0, true
		} else if raw, ok := strings.CutSuffix(text, "s"); ok {
			if n, err := strconv.ParseUint(strings.TrimPrefix(raw, "+"), 10, 32); err == nil {
				return min(n, maxSeconds), false
			}
		}
	} else if n, err := strconv.ParseUint(strings.TrimSpace(setting), 10, 64); err == nil && json.Valid([]byte(setting)) {
		return min(n, maxSeconds/60) * 60, false
	}
	return 5, false
}

func completionWindow(setting string, now time.Time) [4]string {
	const moment = "2006-01-02T15:04"
	seconds, allDay := keepDoneValue(setting)
	var from, until, first, last time.Time
	if allDay {
		from = time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, now.Location())
		end := from.AddDate(0, 0, 1)
		until = end.Add(-time.Millisecond)
		first, last = from, end.Add(-time.Minute)
	} else {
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
