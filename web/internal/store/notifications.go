package store

import (
	"cmp"
	"context"
	"database/sql"
	"slices"
	"strconv"
	"time"
)

const (
	notificationMoment = "2006-01-02T15:04"
	notificationDay    = "2006-01-02"
)

type Notification struct {
	At    string  `json:"at"`
	Key   string  `json:"key"`
	Kind  string  `json:"kind"`
	Task  *string `json:"task"`
	Title string  `json:"title"`
	Due   *string `json:"due"`
	Count int     `json:"count"`
}

// DueNotifications compares civil times represented in UTC. The start of
// each window is exclusive and its end is inclusive (R146).
func DueNotifications(ctx context.Context, db *sql.DB, since, until time.Time, leads []uint32, allDay, summary *string) ([]Notification, error) {
	if !until.After(since) {
		return nil, nil
	}
	tasks, err := queryTasks(ctx, db, `WHERE t.eff_deleted=0 AND t.log_of IS NULL AND `+notArchived+
		` AND t.done IS NULL AND (t.remind IS NOT NULL OR `+effectiveDue+` IS NOT NULL)`)
	if err != nil {
		return nil, err
	}
	leads = slices.Clone(leads)
	slices.Sort(leads)
	leads = slices.Compact(leads)
	allDayAt, summaryAt := notificationClock(allDay), notificationClock(summary)
	var out []Notification
	wanted := func(at time.Time) bool { return at.After(since) && !at.After(until) }
	for _, task := range tasks {
		add := func(at time.Time, kind, suffix string) {
			if wanted(at) {
				out = append(out, Notification{At: at.Format(notificationMoment), Key: "task:" + task.ID + suffix, Kind: kind,
					Task: &task.ID, Title: task.Title, Due: task.EffectiveDue})
			}
		}
		switch {
		case task.Remind != nil:
			if at, err := time.Parse(notificationMoment, *task.Remind); err == nil {
				add(at, "reminder", "")
			} else if len(*task.Remind) >= 10 {
				if day, err := time.Parse(notificationDay, (*task.Remind)[:10]); err == nil {
					clock := allDayAt
					if clock < 0 {
						clock = 9 * time.Hour
					}
					add(day.Add(clock), "reminder", "")
				}
			}
		case task.EffectiveDue != nil:
			if at, err := time.Parse(notificationMoment, *task.EffectiveDue); err == nil {
				for _, lead := range leads {
					add(at.Add(-time.Duration(lead)*time.Minute), "due", ":"+strconv.FormatUint(uint64(lead), 10))
				}
			} else if day, err := time.Parse(notificationDay, *task.EffectiveDue); err == nil && allDayAt >= 0 {
				add(day.Add(allDayAt), "due", "")
			}
		}
	}
	if summaryAt >= 0 {
		y, m, d := since.Date()
		first := time.Date(y, m, d, 0, 0, 0, 0, time.UTC)
		for offset := range 7 {
			day := first.AddDate(0, 0, offset)
			at := day.Add(summaryAt)
			if at.After(until) {
				break
			}
			if !wanted(at) {
				continue
			}
			date := day.Format(notificationDay)
			count := 0
			for _, task := range tasks {
				if !(task.Project && task.ParentID == nil) && task.EffectiveDue != nil &&
					len(*task.EffectiveDue) >= len(date) && (*task.EffectiveDue)[:len(date)] <= date {
					count++
				}
			}
			if count > 0 {
				out = append(out, Notification{At: at.Format(notificationMoment), Key: "summary:" + date, Kind: "summary", Count: count})
			}
		}
	}
	slices.SortFunc(out, func(a, b Notification) int {
		return cmp.Or(cmp.Compare(a.At, b.At), cmp.Compare(a.Key, b.Key))
	})
	return out, nil
}

func notificationClock(text *string) time.Duration {
	if text != nil {
		if at, err := time.Parse("15:04", *text); err == nil {
			return time.Duration(at.Hour())*time.Hour + time.Duration(at.Minute())*time.Minute
		}
	}
	return -1
}
