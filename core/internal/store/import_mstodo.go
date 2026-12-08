package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"
)

func importMicrosoftToDo(ctx context.Context, db *sql.DB, data []byte, now time.Time) (ImportReport, error) {
	var lists []importRow
	if json.Unmarshal(data, &lists) != nil || lists == nil {
		return ImportReport{}, errors.New("not a Microsoft To Do export")
	}
	const dateTime = "2006-01-02T15:04"
	moment := func(raw json.RawMessage, dateOnly bool) json.RawMessage {
		var field importRow
		if json.Unmarshal(raw, &field) != nil {
			return nil
		}
		date, zone := field.string("dateTime"), field.text("timeZone")
		const graphDateTime = "2006-01-02T15:04:05"
		if len(date) < len(graphDateTime) {
			return nil
		}
		parsed, err := time.Parse(graphDateTime, date[:len(graphDateTime)])
		if err != nil {
			return nil
		}
		if dateOnly {
			return importText(parsed.Format(dateLayout))
		}
		if zone == nil || strings.EqualFold(*zone, "UTC") {
			parsed = parsed.In(now.Location())
		}
		return importText(parsed.Format(dateTime))
	}
	completed := importText(now.Format(dateTime))
	var doc importDocument
	var oddRepeat int
	for _, list := range lists {
		if list.string("id") == "" {
			return ImportReport{}, errors.New("Microsoft To Do list has no ID")
		}
		well := list.string("wellknownListName")
		if list["wellknownListName"] == nil {
			well = list.string("wellKnownListName")
		}
		var listID json.RawMessage
		if well != "defaultList" {
			listID = list["id"]
			doc.Lists = append(doc.Lists, importRow{"id": listID, "name": list["displayName"]})
		}
		var tasks []importRow
		if raw := list["tasks"]; raw != nil && json.Unmarshal(raw, &tasks) != nil {
			return ImportReport{}, errors.New("invalid Microsoft To Do tasks")
		}
		for _, task := range tasks {
			id := task.string("id")
			if id == "" {
				return ImportReport{}, errors.New("Microsoft To Do task has no ID")
			}
			var body importRow
			_ = json.Unmarshal(task["body"], &body)
			row := importRow{"id": task["id"], "list": listID, "title": task["title"], "notes": body["content"], "tags": task["categories"],
				"due": moment(task["dueDateTime"], true), "start": moment(task["startDateTime"], true), "remind": moment(task["reminderDateTime"], false)}
			switch task.string("importance") {
			case "high", "low":
				row["priority"] = task["importance"]
			}
			if task.string("status") == "completed" {
				row["done"] = moment(task["completedDateTime"], false)
				if row["done"] == nil {
					row["done"] = completed
				}
			}
			if raw := task["recurrence"]; raw != nil && string(raw) != "null" {
				if rule := graphRepeat(raw); rule != nil {
					row["repeat"], _ = json.Marshal(rule)
				} else {
					oddRepeat++
				}
			}
			doc.Tasks = append(doc.Tasks, row)
			var items []importRow
			if raw := task["checklistItems"]; raw != nil && json.Unmarshal(raw, &items) != nil {
				return ImportReport{}, errors.New("invalid Microsoft To Do checklist items")
			}
			for _, item := range items {
				key := item.string("id")
				if key == "" {
					return ImportReport{}, errors.New("Microsoft To Do checklist item has no ID")
				}
				row := importRow{"id": importText(id + "/" + key), "parent": task["id"], "title": item["displayName"]}
				if checked := item.flag("isChecked"); checked != nil && *checked {
					row["done"] = completed
				}
				doc.Tasks = append(doc.Tasks, row)
			}
		}
	}
	var notes []string
	if oddRepeat != 0 {
		notes = append(notes, fmt.Sprintf("%d tasks repeat on a relative pattern (such as \"the second Tuesday\") that was not converted.", oddRepeat))
	}
	return writeImport(ctx, db, "Microsoft To Do", doc, append(notes, "Attachments and linked resources are not imported."), now)
}

func graphRepeat(raw json.RawMessage) *repeat {
	var recurrence struct {
		Pattern struct {
			Type       string
			Interval   *uint32
			DayOfMonth *uint32
			DaysOfWeek []string
		}
	}
	if json.Unmarshal(raw, &recurrence) != nil {
		return nil
	}
	p := recurrence.Pattern
	interval := uint32(1)
	if p.Interval != nil {
		interval = max(interval, *p.Interval)
	}
	rule := &repeat{Interval: &interval}
	switch p.Type {
	case "daily", "weekly":
		rule.Freq = p.Type
		if p.Type == "weekly" {
			for _, raw := range p.DaysOfWeek {
				for i, day := range []string{"Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"} {
					if strings.EqualFold(raw, day) {
						rule.Weekdays = append(rule.Weekdays, uint32(i+1))
						break
					}
				}
			}
			if len(rule.Weekdays) < 2 {
				rule.Weekdays = nil
			} else {
				slices.Sort(rule.Weekdays)
			}
		}
	case "absoluteMonthly":
		rule.Freq, rule.Monthday = "monthly", p.DayOfMonth
	case "absoluteYearly":
		rule.Freq = "yearly"
	default:
		return nil
	}
	return rule
}
