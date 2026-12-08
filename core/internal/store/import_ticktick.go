package store

import (
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"math/big"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/juev/lists/core/internal/caldav"
)

func tickTickImport(r *csv.Reader, columns map[string]int, width int, now time.Time) (importDocument, []string, error) {
	get := func(row []string, col string) string {
		if i := columns[col] - 1; i >= 0 && i < len(row) {
			return strings.ReplaceAll(row[i], "\r", "\n")
		}
		return ""
	}
	type orderedTask struct {
		order *big.Int
		task  importRow
	}
	var ordered []orderedTask
	var doc importDocument
	lists, boards := map[string]bool{}, map[string]bool{}
	var extraReminders, unmappedRules, notesAsTasks int
	for {
		row, err := r.Read()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return importDocument{}, nil, err
		}
		id := get(row, "taskId")
		if id == "" || len(row) < width/2 {
			continue
		}
		var list json.RawMessage
		folder, name := get(row, "Folder Name"), get(row, "List Name")
		if strings.TrimSpace(folder) != "" || name != "Inbox" {
			key := folder + "\x00" + name
			list = importText(key)
			if !lists[key] {
				if strings.TrimSpace(folder) != "" {
					name = strings.TrimSpace(folder) + ": " + strings.TrimSpace(name)
				}
				doc.Lists = append(doc.Lists, importRow{"id": list, "name": importText(name)})
				lists[key] = true
			}
			if get(row, "View Mode") == "kanban" {
				boards[key] = true
			}
		}
		reminder := get(row, "Reminder")
		var count int
		for line := range strings.SplitSeq(reminder, "\n") {
			if strings.TrimSpace(line) != "" {
				count++
			}
		}
		extraReminders += max(0, count-1)
		start, due, remind := tickTickDates(get(row, "Start Date"), get(row, "Due Date"), get(row, "Is All Day") == "true", reminder, now.Location())
		finish := tickTickInstant(get(row, "Completed Time"))
		if finish.IsZero() {
			finish = now
		}
		done := importText(finish.In(now.Location()).Format("2006-01-02T15:04"))
		task := importRow{"id": importText(id), "list": list, "title": importText(get(row, "Title")), "start": start, "due": due, "remind": remind}
		order, ok := new(big.Int).SetString(strings.TrimSpace(get(row, "Order")), 10)
		if !ok || order.BitLen() > 127 && !(order.Sign() < 0 && order.BitLen() == 128 && order.TrailingZeroBits() == 127) {
			order = big.NewInt(0)
		}
		ordered = append(ordered, orderedTask{order, task})
		if parent := get(row, "parentId"); parent != "" {
			task["parent"] = importText(parent)
		}
		switch strings.TrimSpace(get(row, "Status")) {
		case "-1":
			task["wontDo"] = json.RawMessage("true")
			fallthrough
		case "2":
			task["done"] = done
		}
		switch strings.TrimSpace(get(row, "Priority")) {
		case "5":
			task["priority"] = importText("high")
		case "3":
			task["priority"] = importText("medium")
		case "1":
			task["priority"] = importText("low")
		}
		task["tags"], _ = json.Marshal(strings.Split(get(row, "Tags"), ","))
		kind := get(row, "Kind")
		if kind == "NOTE" {
			notesAsTasks++
		}
		var text []string
		var itemNumber int64
		for line := range strings.SplitSeq(get(row, "Content"), "\n") {
			if mark, first := strings.CutPrefix(line, "▫"); kind == "CHECKLIST" && (first || strings.HasPrefix(line, "▪")) {
				if !first {
					mark = strings.TrimPrefix(line, "▪")
				}
				itemNumber++
				item := importRow{"id": importText(fmt.Sprintf("%s#%d", id, itemNumber)), "title": importText(strings.TrimSpace(mark)), "parent": task["id"], "list": list}
				if !first {
					item["done"] = done
				}
				ordered = append(ordered, orderedTask{big.NewInt(itemNumber - 1), item})
			} else {
				text = append(text, line)
			}
		}
		body := strings.TrimSpace(strings.Join(text, "\n"))
		if raw := strings.TrimPrefix(strings.TrimSpace(get(row, "Repeat")), "RRULE:"); raw != "" {
			if rule := caldav.ParseRRule(raw); rule != nil {
				task["repeat"], _ = json.Marshal(rule)
			} else {
				unmappedRules++
				body = strings.TrimSpace(body + "\nTickTick repeat: " + raw)
			}
		}
		task["notes"] = importText(body)
	}
	slices.SortStableFunc(ordered, func(a, b orderedTask) int { return a.order.Cmp(b.order) })
	for _, entry := range ordered {
		doc.Tasks = append(doc.Tasks, entry.task)
	}
	var notes []string
	for _, line := range []struct {
		count     int
		one, many string
	}{
		{extraReminders, "reminder was beyond the first of a task not imported.", "reminders were beyond the first of a task not imported."},
		{unmappedRules, "repeat rule was not expressible here; the rule text was added to the notes of the task.", "repeat rules were not expressible here; the rule text was added to the notes of the task."},
		{notesAsTasks, "note was imported as tasks.", "notes were imported as tasks."},
		{len(boards), "list was kanban: the columns were not imported.", "lists were kanban: the columns were not imported."},
	} {
		if line.count == 1 {
			notes = append(notes, "1 "+line.one)
		} else if line.count > 1 {
			notes = append(notes, fmt.Sprintf("%d %s", line.count, line.many))
		}
	}
	return doc, append(notes, "A TickTick backup has no list colours, attachments or comments."), nil
}

func tickTickInstant(s string) time.Time {
	for _, layout := range []string{"2006-01-02T15:04:05-0700", time.RFC3339} {
		if instant, err := time.Parse(layout, strings.TrimSpace(s)); err == nil {
			return instant
		}
	}
	return time.Time{}
}

func tickTickDates(startText, dueText string, allDay bool, reminder string, zone *time.Location) (start, due, remind json.RawMessage) {
	a, b := tickTickInstant(startText), tickTickInstant(dueText)
	anchor := a
	if anchor.IsZero() {
		anchor = b
	}
	if anchor.IsZero() {
		return nil, nil, nil
	}
	if b.IsZero() {
		b = a
	}
	day := func(t time.Time) time.Time {
		t = t.UTC()
		y, m, d := t.Date()
		if t.Hour() >= 11 && !(y == 9999 && m == time.December && d == 31) {
			d++
		}
		return time.Date(y, m, d, 0, 0, 0, 0, time.UTC)
	}
	const minute = "2006-01-02T15:04"
	render := func(t time.Time) json.RawMessage {
		if allDay {
			return importText(day(t).Format(dateLayout))
		}
		return importText(t.In(zone).Format(minute))
	}
	due = render(b)
	if !a.IsZero() && !a.Equal(b) {
		start = render(a)
	}
	first, _, _ := strings.Cut(reminder, "\n")
	if offset, ok := tickTickOffset(strings.TrimSpace(first)); ok {
		if allDay {
			anchor, zone = day(anchor), time.UTC
		}
		seconds := anchor.Unix()
		low := time.Date(0, 1, 1, 0, 0, 0, 0, time.UTC).Unix()
		high := time.Date(10000, 1, 1, 0, 0, 0, 0, time.UTC).Unix()
		if offset >= low-seconds && offset < high-seconds {
			remind = importText(time.Unix(seconds+offset, 0).In(zone).Format(minute))
		}
	}
	return
}

func tickTickOffset(s string) (seconds int64, ok bool) {
	sign := int64(1)
	if strings.HasPrefix(s, "-") {
		sign, s = -1, s[1:]
	} else {
		s = strings.TrimPrefix(s, "+")
	}
	s, ok = strings.CutPrefix(s, "P")
	if !ok {
		return 0, false
	}
	var parts int
	var inTime bool
	for s != "" {
		if s[0] == 'T' {
			inTime = true
			s = s[1:]
			continue
		}
		i := strings.IndexFunc(s, func(r rune) bool { return r < '0' || r > '9' })
		if i <= 0 {
			return 0, false
		}
		n, err := strconv.ParseInt(s[:i], 10, 64)
		if err != nil {
			return 0, false
		}
		var unit int64
		switch s[i] {
		case 'W':
			if !inTime {
				unit = 7 * 86400
			}
		case 'D':
			if !inTime {
				unit = 86400
			}
		case 'H':
			if inTime {
				unit = 3600
			}
		case 'M':
			if inTime {
				unit = 60
			}
		case 'S':
			if inTime {
				unit = 1
			}
		}
		if unit == 0 || n > (math.MaxInt64-seconds)/unit {
			return 0, false
		}
		seconds += n * unit
		parts++
		s = s[i+1:]
	}
	return sign * seconds, parts > 0
}
