package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/juev/lists/web/internal/store"
	"golang.org/x/text/cases"
	"golang.org/x/text/language"
)

var (
	quickDate   = regexp.MustCompile(`^([0-9]{1,2})\.([0-9]{1,2})(?:\.([0-9]+))?$`)
	quickTime   = regexp.MustCompile(`^[0-9]{1,2}:[0-9]{2}$`)
	errQuickTag = errors.New("a tag is longer than 196 bytes")
)

func quickDateWord(word string, today time.Time) (time.Time, bool) {
	shift := func(days int) (time.Time, bool) {
		date := today.AddDate(0, 0, days)
		return date, date.Year() <= 9999
	}
	switch word {
	case "today", "сегодня":
		return today, true
	case "tomorrow", "завтра":
		return shift(1)
	case "послезавтра":
		return shift(2)
	}
	weekdays := [...]string{
		" вс воскресенье sun sunday ", " пн понедельник mon monday ", " вт вторник tue tuesday ",
		" ср среда среду wed wednesday ", " чт четверг thu thursday ", " пт пятница пятницу fri friday ",
		" сб суббота субботу sat saturday ",
	}
	for day, names := range weekdays {
		if strings.Contains(names, " "+word+" ") {
			return shift((day-int(today.Weekday())+6)%7 + 1)
		}
	}
	parts := quickDate.FindStringSubmatch(word)
	if parts == nil {
		return time.Time{}, false
	}
	day, _ := strconv.Atoi(parts[1])
	month, _ := strconv.Atoi(parts[2])
	year := today.Year()
	if parts[3] != "" {
		var err error
		year, err = strconv.Atoi(parts[3])
		if err != nil || year > 9999 {
			return time.Time{}, false
		}
		if len(parts[3]) == 2 {
			year += 2000
		}
	}
	date := time.Date(year, time.Month(month), day, 0, 0, 0, 0, time.UTC)
	if int(date.Month()) != month || date.Day() != day {
		return time.Time{}, false
	}
	if parts[3] == "" && date.Before(today) {
		date = date.AddDate(1, 0, 0)
		if date.Day() != day || date.Year() > 9999 {
			return time.Time{}, false
		}
	}
	return date, true
}

func parseQuickAdd(text string, today time.Time) (title, due, list string, priority int64, tags []string) {
	lower := cases.Lower(language.Und)
	var words []string
	var date time.Time
	var hasDate bool
	clock := ""
	for _, word := range strings.Fields(text) {
		switch {
		case len(word) > 1 && word[0] == '#':
			tag := lower.String(strings.TrimLeft(word, "#"))
			if tag != "" {
				tags = append(tags, tag)
			}
			continue
		case len(word) > 1 && word[0] == '@':
			list = strings.ReplaceAll(word[1:], "_", " ")
			continue
		case word == "!" || word == "!!" || word == "!!!":
			priority = int64(len(word))
			continue
		}
		consumed := false
		if clock == "" && quickTime.MatchString(word) {
			if parsed, err := time.Parse("15:04", word); err == nil {
				clock, consumed = parsed.Format("15:04"), true
			}
		}
		if !consumed && !hasDate {
			date, hasDate = quickDateWord(lower.String(word), today)
			consumed = hasDate
		}
		if !consumed {
			words = append(words, word)
		} else if n := len(words); n != 0 && strings.Contains(" в во на к at on by ", " "+lower.String(words[n-1])+" ") {
			words = words[:n-1]
		}
	}
	if hasDate || clock != "" {
		if !hasDate {
			date = today
		}
		due = date.Format(time.DateOnly)
		if clock != "" {
			due += "T" + clock
		}
	}
	return strings.Join(words, " "), due, list, priority, tags
}

func quickAdd(ctx context.Context, db *sql.DB, text, scope string, now time.Time) (store.OpenTask, []taskEdit, error) {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return store.OpenTask{}, nil, err
	}
	defer tx.Rollback()
	var parent, first string
	list := "inbox"
	inProject := strings.HasPrefix(scope, "project:")
	if inProject {
		parent = strings.TrimPrefix(scope, "project:")
		var project bool
		if err := tx.QueryRowContext(ctx, `SELECT eff_list,project FROM tasks WHERE id=? AND purged=0`, parent).Scan(&list, &project); err != nil {
			return store.OpenTask{}, nil, err
		}
		if !project {
			return createSubtaskTx(ctx, tx, parent, strings.TrimSpace(text), now)
		}
	} else if id, ok := strings.CutPrefix(scope, "list:"); ok {
		list = id
	}
	y, m, d := now.Date()
	today := time.Date(y, m, d, 0, 0, 0, 0, time.UTC)
	title, due, named, priority, tags := parseQuickAdd(text, today)
	if named != "" {
		found := ""
		if !inProject {
			found, err = quickAddList(ctx, tx, named)
			if err != nil {
				return store.OpenTask{}, nil, err
			}
		}
		if found == "" {
			title = strings.TrimSpace(title + " @" + named)
		} else {
			list = found
		}
	}
	var fields []newTaskField
	if !inProject {
		var defaultPriority int64
		var dueToday bool
		var raw sql.NullString
		if err := tx.QueryRowContext(ctx, `SELECT default_priority,default_due,(SELECT value FROM fields WHERE kind='settings' AND id='app' AND field='new_task_start')
			FROM lists WHERE id=? AND deleted=0`, list).Scan(&defaultPriority, &dueToday, &raw); err != nil {
			return store.OpenTask{}, nil, err
		}
		if priority == 0 && defaultPriority >= 1 && defaultPriority <= 3 {
			priority = defaultPriority
		}
		if due == "" && dueToday {
			due = today.Format(time.DateOnly)
		}
		var days *uint32
		if raw.Valid && json.Unmarshal([]byte(raw.String), &days) == nil && days != nil && *days <= 365 {
			start := today.AddDate(0, 0, int(*days))
			if day, ok := splitOccurrenceDate(due); ok && day.Before(start) {
				start = day
			}
			fields = append(fields, newTaskField{"start", start.Format(time.DateOnly)})
		}
	}
	if due != "" {
		fields = append(fields, newTaskField{"due", due})
	}
	if priority != 0 {
		fields = append(fields, newTaskField{"priority", priority})
	}
	seen := map[string]bool{}
	for _, tag := range tags {
		if len(tag) > 196 {
			return store.OpenTask{}, nil, errQuickTag
		}
		if !seen[tag] {
			fields = append(fields, newTaskField{"tag:" + tag, true})
			seen[tag] = true
		}
	}
	if err := tx.QueryRowContext(ctx, `SELECT coalesce(min(pos),'') FROM tasks
		WHERE eff_deleted=0 AND log_of IS NULL AND CASE WHEN ?1='' THEN eff_parent IS NULL AND eff_list=?2 ELSE eff_parent=?1 END`, parent, list).Scan(&first); err != nil {
		return store.OpenTask{}, nil, err
	}
	pos := taskPosition("", first)
	if first != "" && pos >= first {
		return store.OpenTask{}, nil, errors.New("cannot prepend before stored position")
	}
	return insertTask(ctx, tx, title, list, pos, parent, fields, now)
}

func quickAddList(ctx context.Context, tx *sql.Tx, name string) (string, error) {
	lower := cases.Lower(language.Und)
	name = lower.String(name)
	rows, err := tx.QueryContext(ctx, `SELECT id,name FROM lists WHERE deleted=0 ORDER BY archived,pos,id`)
	if err != nil {
		return "", err
	}
	defer rows.Close()
	for rows.Next() {
		var id, label string
		if err := rows.Scan(&id, &label); err != nil {
			return "", err
		}
		if lower.String(label) == name || id == "inbox" && (name == "inbox" || name == "входящие") {
			return id, nil
		}
	}
	return "", rows.Err()
}
