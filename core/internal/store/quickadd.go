package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

type quickDraft struct {
	title, listName, due string
	tags                 []string
	priority             int64
}

func QuickAdd(ctx context.Context, db *sql.DB, list, text string, first bool, now time.Time) (OpenTask, error) {
	if !utf8.ValidString(text) {
		return OpenTask{}, errors.New("invalid Quick Add text")
	}
	if list == "" {
		list = "inbox"
	}
	return createTask(ctx, db, list, parseQuickAdd(text, civilDay(now)), false, first, now)
}

func parseQuickAdd(text string, today time.Time) quickDraft {
	var draft quickDraft
	var words []string
	var date, clock string
	seen := map[string]bool{}
	for _, word := range strings.Fields(text) {
		lower := strings.ToLower(word)
		switch {
		case len(word) > 1 && word[0] == '#':
			tag := strings.TrimLeft(lower, "#")
			if tag != "" && !seen[tag] {
				seen[tag] = true
				draft.tags = append(draft.tags, tag)
			}
			continue
		case len(word) > 1 && word[0] == '@':
			draft.listName = strings.ReplaceAll(word[1:], "_", " ")
			continue
		case len(word) <= 3 && strings.Trim(word, "!") == "":
			draft.priority = int64(len(word))
			continue
		}
		if value := quickTime(lower); clock == "" && value != "" {
			clock = value
		} else if value := quickDate(lower, today); date == "" && value != "" {
			date = value
		} else {
			words = append(words, word)
			continue
		}
		if n := len(words); n != 0 {
			switch strings.ToLower(words[n-1]) {
			case "в", "во", "на", "к", "at", "on", "by":
				words = words[:n-1]
			}
		}
	}
	draft.title = strings.Join(words, " ")
	if clock != "" {
		if date == "" {
			date = today.Format(dateLayout)
		}
		date += "T" + clock
	}
	draft.due = date
	return draft
}

func quickTime(word string) string {
	h, m, ok := strings.Cut(word, ":")
	if !ok || len(h) > 2 || len(m) != 2 {
		return ""
	}
	hour, minute := quickNumber(h), quickNumber(m)
	if hour < 0 || hour > 23 || minute < 0 || minute > 59 {
		return ""
	}
	return fmt.Sprintf("%02d:%02d", hour, minute)
}

var quickWeekday = map[string]time.Weekday{
	"пн": time.Monday, "понедельник": time.Monday, "mon": time.Monday, "monday": time.Monday,
	"вт": time.Tuesday, "вторник": time.Tuesday, "tue": time.Tuesday, "tuesday": time.Tuesday,
	"ср": time.Wednesday, "среда": time.Wednesday, "среду": time.Wednesday, "wed": time.Wednesday, "wednesday": time.Wednesday,
	"чт": time.Thursday, "четверг": time.Thursday, "thu": time.Thursday, "thursday": time.Thursday,
	"пт": time.Friday, "пятница": time.Friday, "пятницу": time.Friday, "fri": time.Friday, "friday": time.Friday,
	"сб": time.Saturday, "суббота": time.Saturday, "субботу": time.Saturday, "sat": time.Saturday, "saturday": time.Saturday,
	"вс": time.Sunday, "воскресенье": time.Sunday, "sun": time.Sunday, "sunday": time.Sunday,
}

func quickDate(word string, today time.Time) string {
	ahead := 0
	switch word {
	case "today", "сегодня":
	case "tomorrow", "завтра":
		ahead = 1
	case "послезавтра":
		ahead = 2
	default:
		if weekday, ok := quickWeekday[word]; ok {
			ahead = (int(weekday-today.Weekday())+6+7)%7 + 1
		} else {
			return quickNumericDate(word, today)
		}
	}
	day := today.AddDate(0, 0, ahead)
	if day.Year() > 9999 {
		return ""
	}
	return day.Format(dateLayout)
}

func quickNumericDate(word string, today time.Time) string {
	parts := strings.SplitN(word, ".", 4)
	if len(parts) < 2 || len(parts) > 3 || len(parts[0]) > 2 || len(parts[1]) > 2 {
		return ""
	}
	d, m := quickNumber(parts[0]), time.Month(quickNumber(parts[1]))
	y := today.Year()
	if len(parts) == 3 {
		y = quickNumber(parts[2])
		if y < 0 || y > 9999 {
			return ""
		}
		if len(parts[2]) == 2 {
			y += 2000
		}
	}
	date := time.Date(y, m, d, 0, 0, 0, 0, time.UTC)
	if date.Month() != m || date.Day() != d {
		return ""
	}
	if len(parts) == 2 && date.Before(today) {
		date = date.AddDate(1, 0, 0)
		if date.Year() > 9999 || date.Month() != m || date.Day() != d {
			return ""
		}
	}
	return date.Format(dateLayout)
}

func quickNumber(s string) int {
	if s == "" || strings.Trim(s, "0123456789") != "" {
		return -1
	}
	n, err := strconv.Atoi(s)
	if err != nil {
		return -1
	}
	return n
}

func quickList(ctx context.Context, tx *sql.Tx, name string) (string, error) {
	rows, err := tx.QueryContext(ctx, `SELECT id,name FROM lists WHERE deleted=0 ORDER BY archived,pos,id`)
	if err != nil {
		return "", err
	}
	defer rows.Close()
	wanted := strings.ToLower(name)
	for rows.Next() {
		var id, name string
		if err := rows.Scan(&id, &name); err != nil {
			return "", err
		}
		if strings.ToLower(name) == wanted || id == "inbox" && (wanted == "inbox" || wanted == "входящие") {
			return id, nil
		}
	}
	return "", rows.Err()
}
