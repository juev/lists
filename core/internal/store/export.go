package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"os"
	"strings"
	"time"
)

var ErrExportList = errors.New("list not found")

func ExportJSON(ctx context.Context, db *sql.DB, root *os.Root, out io.Writer, list string, now time.Time) error {
	tx, err := db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return err
	}
	defer tx.Rollback()
	lists, err := exportLists(ctx, tx, list)
	if err != nil {
		return err
	}
	if list != "" && len(lists) == 0 {
		return ErrExportList
	}
	rows, err := exportTasks(ctx, tx, list)
	if err != nil {
		return err
	}
	tasks := make([]map[string]any, 0, len(rows))
	for _, t := range rows {
		files := []map[string]any{}
		if t.Attachments != 0 {
			attachments, err := Attachments(ctx, tx, root, t.ID)
			if err != nil {
				return err
			}
			for _, a := range attachments {
				files = append(files, map[string]any{"name": a.Name, "mime": a.MIME, "size": a.Size, "sha256": a.digest})
			}
		}
		tasks = append(tasks, map[string]any{
			"id": t.ID, "list": t.ListID, "parent": t.ParentID, "title": t.Title, "notes": t.Notes,
			"start": t.Start, "due": t.Due, "remind": t.Remind, "priority": priorityName(t.Priority),
			"tags": t.Tags, "repeat": t.Repeat, "done": t.Done, "wontDo": t.Wont, "project": t.Project, "attachments": files,
		})
	}
	filters := []savedFilter{}
	if list == "" {
		filters, err = savedFilters(ctx, tx)
		if err != nil {
			return err
		}
	}
	enc := json.NewEncoder(out)
	enc.SetIndent("", "  ")
	return enc.Encode(map[string]any{
		"format": "lists", "version": 1, "exported": now.Format("2006-01-02T15:04"),
		"lists": lists, "tasks": tasks, "filters": filters,
	})
}

func exportTasks(ctx context.Context, q taskQuerier, list string) ([]OpenTask, error) {
	return queryTasks(ctx, q, `WHERE t.eff_deleted=0 AND (?1='' OR t.list_id=?1) ORDER BY t.parent_id IS NOT NULL,t.pos,t.id`, list)
}

type exportedList struct {
	ID              string `json:"id"`
	Name            string `json:"name"`
	Color           string `json:"color"`
	Icon            string `json:"icon"`
	Sort            string `json:"sort"`
	Archived        bool   `json:"archived"`
	ShowDone        bool   `json:"showDone"`
	DefaultDueToday bool   `json:"defaultDueToday"`
	DefaultPriority string `json:"defaultPriority"`
}

func exportLists(ctx context.Context, q taskQuerier, list string) ([]exportedList, error) {
	rows, err := q.QueryContext(ctx, `SELECT id,name,color,icon,sort,archived,show_done,default_due,default_priority
		FROM lists WHERE deleted=0 AND (?1='' OR id=?1) ORDER BY id!='inbox',pos,id`, list)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	lists := []exportedList{}
	for rows.Next() {
		var l exportedList
		var priority int64
		if err := rows.Scan(&l.ID, &l.Name, &l.Color, &l.Icon, &l.Sort, &l.Archived, &l.ShowDone, &l.DefaultDueToday, &priority); err != nil {
			return nil, err
		}
		switch l.Sort {
		case "due", "priority", "title", "start":
		default:
			l.Sort = "manual"
		}
		l.DefaultPriority = priorityName(priority)
		lists = append(lists, l)
	}
	return lists, rows.Err()
}

func priorityName(priority int64) string {
	if priority < 1 || priority > 3 {
		return "none"
	}
	return [...]string{"none", "low", "medium", "high"}[priority]
}

type dueWindow struct {
	Kind string  `json:"kind"`
	Days *uint32 `json:"days,omitempty"`
}

type filterSpec struct {
	Due         dueWindow `json:"due"`
	ListIDs     []string  `json:"list_ids,omitempty"`
	Tags        []string  `json:"tags,omitempty"`
	MinPriority string    `json:"min_priority"`
	Status      string    `json:"status"`
	Text        string    `json:"text,omitempty"`
}

func decodeFilter(raw string) filterSpec {
	f, _ := parseFilter(raw)
	return f
}

func parseFilter(raw string) (filterSpec, bool) {
	defaults := filterSpec{Due: dueWindow{Kind: "any"}, MinPriority: "none", Status: "open"}
	f := defaults
	if !strings.HasPrefix(strings.TrimSpace(raw), "{") || json.Unmarshal([]byte(raw), &f) != nil {
		return defaults, false
	}
	switch f.Due.Kind {
	case "any", "overdue", "today", "nodate":
		f.Due.Days = nil
	case "next":
		if f.Due.Days == nil {
			return defaults, false
		}
	default:
		return defaults, false
	}
	switch f.Status {
	case "open", "done", "wont", "all":
	default:
		return defaults, false
	}
	switch f.MinPriority {
	case "none", "low", "medium", "high":
	default:
		return defaults, false
	}
	if len(f.ListIDs) == 0 {
		f.ListIDs = nil
	}
	if len(f.Tags) == 0 {
		f.Tags = nil
	}
	return f, true
}

type savedFilter struct {
	ID   string     `json:"id"`
	Name string     `json:"name"`
	Spec filterSpec `json:"spec"`
}

func savedFilters(ctx context.Context, q taskQuerier) ([]savedFilter, error) {
	rows, err := q.QueryContext(ctx, `SELECT id,name,spec FROM filters WHERE deleted=0 ORDER BY pos,id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	filters := []savedFilter{}
	for rows.Next() {
		var id, name, raw string
		if err := rows.Scan(&id, &name, &raw); err != nil {
			return nil, err
		}
		filters = append(filters, savedFilter{id, name, decodeFilter(raw)})
	}
	return filters, rows.Err()
}
