package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strconv"
	"time"
)

var ErrOverviewSync = errors.New("sync status is not available in the Go server")

const overviewOpen = `t.eff_deleted=0 AND t.log_of IS NULL AND t.done IS NULL AND NOT (t.project=1 AND t.eff_parent IS NULL) AND ` + notArchived
const overviewToday = `substr(` + effectiveDate + `,1,10)<=?1 AND (` + effectiveStart + ` IS NULL OR substr(` + effectiveStart + `,1,10)<=?1)`

func Overview(ctx context.Context, db *sql.DB, now time.Time) (map[string]any, error) {
	tx, err := db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var lastOK, lastError *string
	var configured bool
	if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM meta WHERE key='sync'),
		(SELECT value FROM meta WHERE key='sync_ok'), (SELECT value FROM meta WHERE key='sync_error')`).Scan(&configured, &lastOK, &lastError); err != nil {
		return nil, err
	}
	if configured {
		return nil, ErrOverviewSync
	}
	var inbox, today, overdue, upcoming, trash int
	if err := tx.QueryRowContext(ctx, `SELECT
		count(*) FILTER (WHERE t.eff_deleted=0 AND t.log_of IS NULL AND t.done IS NULL AND t.eff_list='inbox' AND t.eff_parent IS NULL AND t.project=0),
		count(*) FILTER (WHERE `+overviewOpen+` AND `+overviewToday+`),
		count(*) FILTER (WHERE `+overviewOpen+` AND `+overviewToday+` AND substr(`+effectiveDue+`,1,10)<?1),
		count(*) FILTER (WHERE `+overviewOpen+` AND (substr(`+effectiveDate+`,1,10)>?1 OR substr(`+effectiveStart+`,1,10)>?1)),
		count(*) FILTER (WHERE t.deleted=1 AND t.purged=0)
		FROM tasks t LEFT JOIN tasks p ON p.id=t.eff_parent AND p.project=1 AND p.eff_parent IS NULL`, now.Format("2006-01-02")).Scan(&inbox, &today, &overdue, &upcoming, &trash); err != nil {
		return nil, err
	}
	projects, err := queryTasks(ctx, tx, `WHERE t.eff_deleted=0 AND t.log_of IS NULL AND `+notArchived+`
		AND t.project=1 AND t.done IS NULL AND t.eff_parent IS NULL
		ORDER BY t.eff_list!='inbox', (SELECT pos FROM lists WHERE id=t.eff_list), t.eff_list,t.pos,t.id`)
	if err != nil {
		return nil, err
	}
	setting, err := keepDoneSetting(ctx, tx)
	if err != nil {
		return nil, err
	}
	window := completionWindow(setting, now)
	filters, err := overviewFilters(ctx, tx, now, window)
	if err != nil {
		return nil, err
	}
	lists, err := overviewLists(ctx, tx)
	if err != nil {
		return nil, err
	}
	tags, err := overviewTags(ctx, tx)
	if err != nil {
		return nil, err
	}
	var raw, sort string
	if err := tx.QueryRowContext(ctx, `SELECT coalesce((SELECT value FROM fields WHERE kind='list' AND id='inbox' AND field='today_sort'), '')`).Scan(&raw); err != nil {
		return nil, err
	}
	_ = json.Unmarshal([]byte(raw), &sort)
	sort = sortOr(sort, "due")
	seconds, allDay := keepDoneValue(setting)
	var keep any = seconds
	if allDay {
		keep = "day"
	}
	var kept any
	if window[0] != "" {
		var first sql.NullString
		if err := tx.QueryRowContext(ctx, `SELECT min(substr(t.done_stamp,1,12)) FROM tasks t WHERE t.eff_deleted=0 AND `+recentCompletion,
			window[0], window[1], window[2], window[3]).Scan(&first); err != nil {
			return nil, err
		}
		if stamp, err := strconv.ParseInt(first.String, 16, 64); err == nil {
			until := stamp + int64(seconds)*1000
			if allDay {
				until, _ = strconv.ParseInt(window[1], 16, 64)
			}
			kept = max(0, until-now.UnixMilli())/1000 + 1
		}
	}
	return map[string]any{
		"lists": lists, "tags": tags, "projects": projects, "filters": filters,
		"counts":    map[string]int{"inbox": inbox, "today": today, "overdue": overdue, "upcoming": upcoming, "trash": trash},
		"sync":      map[string]any{"configured": false, "pending": 0, "attachmentsWaiting": 0, "lastOk": lastOK, "lastError": lastError},
		"todaySort": sort, "keepDone": keep, "keptFor": kept,
	}, nil
}

func sortOr(sort, fallback string) string {
	switch sort {
	case "manual", "due", "priority", "title", "start":
		return sort
	}
	return fallback
}

const listColumns = `l.id,l.name,l.color,l.icon,l.sort,l.show_done,l.default_priority,l.default_due,l.archived,
		(SELECT count(*) FROM tasks t WHERE t.eff_list=l.id AND t.eff_parent IS NULL AND t.done IS NULL
		AND t.eff_deleted=0 AND t.log_of IS NULL AND t.project=0)`

func List(ctx context.Context, tx *sql.Tx, id string) (map[string]any, error) {
	return scanList(tx.QueryRowContext(ctx, `SELECT `+listColumns+` FROM lists l WHERE l.id=? AND l.deleted=0`, id))
}

func scanList(row interface{ Scan(...any) error }) (map[string]any, error) {
	var id, name, color, icon, sort string
	var showDone, defaultDue, archived bool
	var priority, open int
	if err := row.Scan(&id, &name, &color, &icon, &sort, &showDone, &priority, &defaultDue, &archived, &open); err != nil {
		return nil, err
	}
	if priority < 1 || priority > 3 {
		priority = 0
	}
	return map[string]any{"id": id, "name": name, "color": color, "icon": icon, "sort": sortOr(sort, "manual"),
		"showDone": showDone, "defaultPriority": priority, "defaultDueToday": defaultDue, "archived": archived, "open": open}, nil
}

func overviewLists(ctx context.Context, tx *sql.Tx) ([]map[string]any, error) {
	rows, err := tx.QueryContext(ctx, `SELECT `+listColumns+` FROM lists l WHERE l.deleted=0 ORDER BY l.id!='inbox',l.pos,l.id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []map[string]any{}
	for rows.Next() {
		list, err := scanList(rows)
		if err != nil {
			return nil, err
		}
		result = append(result, list)
	}
	return result, rows.Err()
}

func overviewTags(ctx context.Context, tx *sql.Tx) ([]map[string]any, error) {
	rows, err := tx.QueryContext(ctx, `SELECT g.tag,count(*) FROM task_tags g JOIN tasks t ON t.id=g.task_id
		WHERE `+overviewOpen+` GROUP BY g.tag ORDER BY g.tag`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []map[string]any{}
	for rows.Next() {
		var name string
		var open int
		if err := rows.Scan(&name, &open); err != nil {
			return nil, err
		}
		result = append(result, map[string]any{"name": name, "open": open})
	}
	return result, rows.Err()
}

func overviewFilters(ctx context.Context, tx *sql.Tx, now time.Time, window [4]string) ([]map[string]any, error) {
	rows, err := tx.QueryContext(ctx, `SELECT id,name,spec FROM filters WHERE deleted=0 ORDER BY pos,id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []map[string]any{}
	for rows.Next() {
		var id, name, raw string
		if err := rows.Scan(&id, &name, &raw); err != nil {
			return nil, err
		}
		spec := parseFilter(raw)
		tasks, err := filterTasks(ctx, tx, now, window, spec)
		if err != nil {
			return nil, err
		}
		open := 0
		for _, task := range tasks {
			if task.Done == nil {
				open++
			}
		}
		result = append(result, map[string]any{"id": id, "name": name, "open": open, "spec": spec})
	}
	return result, rows.Err()
}
