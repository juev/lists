package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"os"
	"strconv"
	"strings"
	"time"
)

const openView = `t.eff_deleted=0 AND t.log_of IS NULL AND t.done IS NULL AND ` + notArchived + ` AND NOT(t.project=1 AND t.eff_parent IS NULL)`

func ReadOverview(ctx context.Context, db *sql.DB, root *os.Root, now time.Time) (map[string]any, error) {
	tx, err := db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	lists, err := overviewLists(ctx, tx, "")
	if err != nil {
		return nil, err
	}
	tags, err := overviewTags(ctx, tx)
	if err != nil {
		return nil, err
	}
	projects, err := queryTasks(ctx, tx, `WHERE t.eff_deleted=0 AND t.log_of IS NULL AND `+notArchived+` AND t.project=1 AND t.done IS NULL AND t.eff_parent IS NULL
 ORDER BY t.eff_list!='inbox',(SELECT pos FROM lists WHERE id=t.eff_list),t.eff_list,t.pos,t.id`)
	if err != nil {
		return nil, err
	}
	var inbox, today, overdue, upcoming, trash int

	err = tx.QueryRowContext(ctx, `SELECT
 count(*) FILTER (WHERE t.eff_deleted=0 AND t.log_of IS NULL AND t.done IS NULL AND t.eff_list='inbox' AND t.eff_parent IS NULL AND t.project=0),
 count(*) FILTER (WHERE `+openView+` AND `+todayCondition+`),
 count(*) FILTER (WHERE `+openView+` AND `+todayCondition+` AND substr(`+effectiveDue+`,1,10)<:today),
 count(*) FILTER (WHERE `+openView+` AND (substr(`+effectiveDate+`,1,10)>:today OR substr(`+effectiveStart+`,1,10)>:today)),
 count(*) FILTER (WHERE t.deleted=1 AND t.purged=0)
 FROM tasks t LEFT JOIN tasks p ON p.id=t.eff_parent AND p.project=1 AND p.eff_parent IS NULL`, now.Format(dateLayout)).Scan(&inbox, &today, &overdue, &upcoming, &trash)
	if err != nil {
		return nil, err
	}
	var sortSetting, keepSetting string
	err = tx.QueryRowContext(ctx, `SELECT
 coalesce((SELECT value FROM fields WHERE kind='list' AND id='inbox' AND field='today_sort'),''),
 coalesce((SELECT value FROM fields WHERE kind='settings' AND id='app' AND field='keep_done'),'')`).Scan(&sortSetting, &keepSetting)
	if err != nil {
		return nil, err
	}
	var sort string
	_ = json.Unmarshal([]byte(sortSetting), &sort)
	sort = listSort(sort, "due")
	window := completionWindow(keepSetting, now)
	saved, err := savedFilters(ctx, tx)
	if err != nil {
		return nil, err
	}
	type countedFilter struct {
		savedFilter
		Open int `json:"open"`
	}
	filters := make([]countedFilter, 0, len(saved))
	for _, filter := range saved {
		tasks, err := filterTasks(ctx, tx, now, window, filter.Spec)
		if err != nil {
			return nil, err
		}
		open := 0
		for _, task := range tasks {
			if task.Done == nil {
				open++
			}
		}
		filters = append(filters, countedFilter{filter, open})
	}
	seconds, day := keepDone(keepSetting)
	var keep any = seconds
	if day {
		keep = "day"
	}
	var keptFor any
	if window[0] != "" {
		var first sql.NullString
		err := tx.QueryRowContext(ctx, `SELECT min(substr(t.done_stamp,1,12)) FROM tasks t WHERE t.eff_deleted=0 AND `+recentCompletion, window[0], window[1], window[2], window[3]).Scan(&first)
		if err != nil {
			return nil, err
		}
		if done, err := strconv.ParseInt(first.String, 16, 64); err == nil {
			leave := done + int64(seconds)*1000
			if day {
				leave, _ = strconv.ParseInt(window[1], 16, 64)
			}
			keptFor = max(0, leave-now.UnixMilli())/1000 + 1
		}
	}
	sync, err := overviewSync(ctx, tx, root)
	if err != nil {
		return nil, err
	}
	return map[string]any{"lists": lists, "tags": tags, "projects": projects, "filters": filters, "counts": map[string]int{"inbox": inbox, "today": today, "overdue": overdue, "upcoming": upcoming, "trash": trash}, "sync": sync, "todaySort": sort, "keepDone": keep, "keptFor": keptFor}, nil
}

func listSort(value, fallback string) string {
	switch value {
	case "manual", "due", "priority", "title", "start":
		return value
	}
	return fallback
}

func overviewLists(ctx context.Context, tx *sql.Tx, onlyID string) ([]map[string]any, error) {
	rows, err := tx.QueryContext(ctx, `SELECT l.id,l.name,l.color,l.icon,l.sort,l.show_done,l.default_priority,l.default_due,l.archived,
 (SELECT count(*) FROM tasks t WHERE t.eff_list=l.id AND t.eff_parent IS NULL AND t.done IS NULL AND t.eff_deleted=0 AND t.log_of IS NULL AND t.project=0)
 FROM lists l WHERE l.deleted=0 AND (?1='' OR l.id=?1) ORDER BY l.id!='inbox',l.pos,l.id`, onlyID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	lists := []map[string]any{}
	for rows.Next() {
		var id, name, color, icon, sort string
		var show, due, archived bool
		var priority, open int64
		if err := rows.Scan(&id, &name, &color, &icon, &sort, &show, &priority, &due, &archived, &open); err != nil {
			return nil, err
		}
		if priority < 1 || priority > 3 {
			priority = 0
		}
		lists = append(lists, map[string]any{"id": id, "name": name, "color": color, "icon": icon, "sort": listSort(sort, "manual"), "showDone": show, "defaultPriority": priority, "defaultDueToday": due, "archived": archived, "open": open})
	}
	return lists, rows.Err()
}

func overviewTags(ctx context.Context, tx *sql.Tx) ([]map[string]any, error) {
	rows, err := tx.QueryContext(ctx, `SELECT g.tag,count(*) FROM task_tags g JOIN tasks t ON t.id=g.task_id WHERE `+openView+` GROUP BY g.tag ORDER BY g.tag`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	tags := []map[string]any{}
	for rows.Next() {
		var tag string
		var open int
		if err := rows.Scan(&tag, &open); err != nil {
			return nil, err
		}
		tags = append(tags, map[string]any{"name": tag, "open": open})
	}
	return tags, rows.Err()
}

func overviewSync(ctx context.Context, tx *sql.Tx, root *os.Root) (map[string]any, error) {
	var raw, bound, lastOK, lastError sql.NullString
	err := tx.QueryRowContext(ctx, `SELECT (SELECT value FROM meta WHERE key='sync'), (SELECT value FROM meta WHERE key='go_folder_vault'),
 (SELECT value FROM meta WHERE key='sync_ok'), (SELECT value FROM meta WHERE key='sync_error')`).Scan(&raw, &bound, &lastOK, &lastError)
	if err != nil {
		return nil, err
	}
	var config struct {
		Kind            string
		Path, URL, User *string
	}
	if json.Unmarshal([]byte(raw.String), &config) != nil {
		config.Kind = ""
	}
	calDAV := strings.HasPrefix(bound.String, "caldav:") || config.Kind == "caldav" && config.URL != nil && config.User != nil
	files := !calDAV && (bound.String != "" || config.Kind == "folder" && config.Path != nil || config.Kind == "webdav" && config.URL != nil && config.User != nil)
	configured := files || calDAV
	var pending, waiting int
	if configured {
		err := tx.QueryRowContext(ctx, `SELECT (SELECT count(*) FROM fields WHERE dirty=1)+(SELECT coalesce(sum(changes),0) FROM outbox)`).Scan(&pending)
		if err != nil {
			return nil, err
		}
	}
	if files {
		rows, err := tx.QueryContext(ctx, `SELECT DISTINCT a.sha256, EXISTS(SELECT 1 FROM blobs_uploaded b WHERE b.sha256=a.sha256)
   FROM attachments a JOIN tasks t ON t.id=a.task_id WHERE a.deleted=0 AND t.purged=0`)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		for rows.Next() {
			var digest string
			var uploaded bool
			if err := rows.Scan(&digest, &uploaded); err != nil {
				return nil, err
			}
			if path, err := blobPath(digest); err == nil {
				info, err := root.Lstat(path)
				if !uploaded || err != nil || !info.Mode().IsRegular() {
					waiting++
				}
			}
		}
		if err := rows.Err(); err != nil {
			return nil, err
		}
	}
	var lastOKValue, lastErrorValue any
	if lastOK.Valid {
		lastOKValue = lastOK.String
	}
	if lastError.Valid {
		lastErrorValue = lastError.String
	}
	return map[string]any{"configured": configured, "pending": pending, "attachmentsWaiting": waiting, "lastOk": lastOKValue, "lastError": lastErrorValue}, nil
}
