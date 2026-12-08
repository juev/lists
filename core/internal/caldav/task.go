package caldav

import (
	"slices"
	"strconv"
	"strings"
	"time"

	"golang.org/x/text/cases"
	"golang.org/x/text/language"
)

type RemoteTask struct {
	UID       string     `json:"uid"`
	Title     string     `json:"title"`
	Notes     string     `json:"notes"`
	Start     *string    `json:"start"`
	Due       *string    `json:"due"`
	Completed *string    `json:"completed"`
	Priority  int        `json:"priority"`
	Tags      []string   `json:"tags"`
	Done      bool       `json:"done"`
	Wont      bool       `json:"wont"`
	Parent    *string    `json:"parent"`
	RRule     *string    `json:"rrule"`
	ForeignRR bool       `json:"foreign_rrule"`
	Repeat    *Repeat    `json:"-"`
	State     *TaskState `json:"-"`
}

// ReadTask projects the first VTODO without applying any local changes.
func ReadTask(calendar *Component, local *time.Location) *RemoteTask {
	for _, todo := range calendar.Children {
		if todo.Name != "VTODO" {
			continue
		}
		value := func(name string) string {
			for _, p := range todo.Properties {
				if p.Name == name {
					return p.Value
				}
			}
			return ""
		}
		uid := strings.TrimSpace(value("UID"))
		if uid == "" {
			return nil
		}
		status := value("STATUS")
		task := &RemoteTask{UID: uid, Title: strings.TrimSpace(unescapeText(value("SUMMARY"))), Notes: unescapeText(value("DESCRIPTION")),
			Start: readMoment(value("DTSTART"), local), Due: readMoment(value("DUE"), local),
			Completed: readMoment(value("COMPLETED"), local), Wont: strings.EqualFold(strings.TrimSpace(status), "CANCELLED"), Tags: []string{}}
		task.State = decodeTaskState(value("X-LISTS-STATE"))
		task.Done = task.Wont || task.Completed != nil || strings.EqualFold(status, "COMPLETED")
		priority, _ := strconv.Atoi(strings.TrimSpace(value("PRIORITY")))
		switch {
		case priority >= 1 && priority <= 4:
			task.Priority = 3
		case priority == 5:
			task.Priority = 2
		case priority >= 6 && priority <= 9:
			task.Priority = 1
		}
		lower := cases.Lower(language.Und)
		var parentSeen bool
		for _, p := range todo.Properties {
			switch p.Name {
			case "RRULE":
				if task.RRule == nil && !task.ForeignRR {
					task.Repeat = ParseRRule(p.Value)
					if task.Repeat == nil {
						task.ForeignRR = true
					} else {
						rule := canonicalRRule(task.Repeat)
						task.RRule = &rule
					}
				}
			case "CATEGORIES":
				start := 0
				for i := 0; i <= len(p.Value); i++ {
					if i < len(p.Value) && p.Value[i] == '\\' && i+1 < len(p.Value) {
						i++
						continue
					}
					if i == len(p.Value) || p.Value[i] == ',' {
						tag := strings.Join(strings.Fields(lower.String(unescapeText(p.Value[start:i]))), "-")
						if tag != "" && len(tag) <= 196 {
							task.Tags = append(task.Tags, tag)
						}
						start = i + 1
					}
				}
			case "RELATED-TO":
				if parentSeen {
					continue
				}
				if i := slices.IndexFunc(p.Params, func(a Parameter) bool { return a.Name == "RELTYPE" }); i >= 0 &&
					!strings.EqualFold(strings.Trim(p.Params[i].Value, `"`), "PARENT") {
					continue
				}
				parentSeen = true
				if parent := strings.TrimSpace(p.Value); parent != "" {
					task.Parent = &parent
				}
			}
		}
		slices.Sort(task.Tags)
		task.Tags = slices.Compact(task.Tags)
		return task
	}
	return nil
}

func unescapeText(s string) string {
	if !strings.Contains(s, `\`) {
		return s
	}
	var out strings.Builder
	for i := 0; i < len(s); i++ {
		ch := s[i]
		if ch == '\\' {
			i++
			if i == len(s) {
				break
			}
			ch = s[i]
			if ch == 'n' || ch == 'N' {
				ch = '\n'
			}
		}
		out.WriteByte(ch)
	}
	return out.String()
}

func readMoment(value string, local *time.Location) *string {
	value = strings.TrimSpace(value)
	if len(value) == 8 {
		if parsed, err := time.Parse("20060102", value); err == nil {
			date := parsed.Format(time.DateOnly)
			return &date
		}
		return nil
	}
	body, utc := strings.CutSuffix(value, "Z")
	if len(body) != len("20060102T150405") {
		return nil
	}
	parsed, err := time.Parse("20060102T150405", body)
	if err != nil {
		return nil
	}
	if utc {
		parsed = parsed.In(local)
	}
	moment := parsed.Format("2006-01-02T15:04")
	return &moment
}
