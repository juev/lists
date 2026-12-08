package main

import (
	"strings"
	"time"

	"github.com/juev/lists/web/internal/store"
)

func nextOccurrence(rule store.RepeatRule, current, today time.Time) (time.Time, bool) {
	if rule.Count != nil && *rule.Count <= 1 {
		return time.Time{}, false
	}
	if rule.FromDone {
		current = today
	}
	var weekdays uint8
	for _, day := range rule.Weekdays {
		if day >= 1 && day <= 7 {
			weekdays |= 1 << (day - 1)
		}
	}
	next, ok := stepOccurrence(rule, current, weekdays)
	for guard := 0; ok && !next.After(today) && guard < 10_000; guard++ {
		next, ok = stepOccurrence(rule, next, weekdays)
	}
	if ok && rule.Until != nil && !strings.ContainsRune(*rule.Until, 'T') {
		if until, valid := parseTaskMoment(*rule.Until); valid && next.After(until) {
			return time.Time{}, false
		}
	}
	return next, ok
}

func stepOccurrence(rule store.RepeatRule, from time.Time, weekdays uint8) (time.Time, bool) {
	interval := 1
	if rule.Interval != nil {
		// Eight million days already exceed the entire civil year range.
		interval = int(min(8_000_000, max(1, *rule.Interval)))
	}
	var next time.Time
	var years, months, days int
	switch rule.Freq {
	case "daily":
		days = interval
	case "weekly":
		weekday := (int(from.Weekday())+6)%7 + 1
		days = interval * 7
		for day := 1; day <= 7; day++ {
			if weekdays&(1<<(day-1)) != 0 {
				step := day - weekday
				if step <= 0 {
					step += interval * 7
				}
				days = min(days, step)
			}
		}
	case "monthly":
		months = interval
	case "yearly":
		years = interval
	default:
		return next, false
	}
	if days != 0 {
		next = from.AddDate(0, 0, days)
	} else {
		first := time.Date(from.Year(), from.Month(), 1, 0, 0, 0, 0, time.UTC).AddDate(years, months, 0)
		last := first.AddDate(0, 1, -1).Day()
		day := from.Day()
		if rule.Freq == "monthly" {
			switch {
			case rule.Nth != nil && rule.NthWeekday != nil && *rule.NthWeekday >= 1 && *rule.NthWeekday <= 7:
				day = 1 + (int(*rule.NthWeekday)%7-int(first.Weekday())+7)%7
				maxWeek := (last - day) / 7
				week := maxWeek
				if *rule.Nth >= 0 {
					week = min(maxWeek, int(max(1, *rule.Nth))-1)
				}
				day += week * 7
			case rule.Monthday != nil:
				day = int(min(uint32(last), max(1, *rule.Monthday)))
			}
		}
		next = first.AddDate(0, 0, min(day, last)-1)
	}
	return next, next.Year() >= -9999 && next.Year() <= 9999
}
