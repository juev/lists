package store

import (
	"slices"
	"strconv"
	"strings"
	"time"
)

// importRRule accepts the iCalendar subset representable by Lists repeats.
func importRRule(value string) *repeat {
	interval := uint32(1)
	rule := repeat{Interval: &interval}
	type dayRule struct {
		weekday uint32
		nth     int32
		ordinal bool
	}
	var days []dayRule
	for part := range strings.SplitSeq(strings.TrimSpace(value), ";") {
		if part == "" {
			continue
		}
		key, val, ok := strings.Cut(part, "=")
		if !ok {
			return nil
		}
		key = strings.ToUpper(key)
		switch key {
		case "FREQ":
			rule.Freq = strings.ToLower(val)
			if !validImportRepeat(&rule) {
				return nil
			}
		case "INTERVAL", "COUNT":
			n, err := strconv.ParseUint(val, 10, 32)
			if err != nil || key == "INTERVAL" && n == 0 {
				return nil
			}
			if key == "INTERVAL" {
				interval = uint32(n)
			} else {
				count := uint32(n)
				rule.Count = &count
			}
		case "UNTIL":
			if len(val) < 8 {
				return nil
			}
			date, err := time.Parse("20060102", val[:8])
			if err != nil {
				return nil
			}
			text := date.Format(dateLayout)
			rule.Until = &text
		case "BYDAY":
			for raw := range strings.SplitSeq(val, ",") {
				if len(raw) < 2 {
					return nil
				}
				prefix, suffix := raw[:len(raw)-2], strings.ToUpper(raw[len(raw)-2:])
				day := slices.Index([]string{"MO", "TU", "WE", "TH", "FR", "SA", "SU"}, suffix)
				if day < 0 {
					return nil
				}
				var nth int64
				if prefix != "" {
					var err error
					nth, err = strconv.ParseInt(prefix, 10, 32)
					if err != nil {
						return nil
					}
				}
				days = append(days, dayRule{uint32(day + 1), int32(nth), prefix != ""})
			}
		case "BYMONTHDAY":
			day, err := strconv.ParseInt(val, 10, 32)
			if err != nil {
				return nil
			}
			if day == -1 {
				day = 31
			}
			if day < 1 || day > 31 {
				return nil
			}
			monthDay := uint32(day)
			rule.Monthday = &monthDay
		case "WKST":
		default:
			return nil
		}
	}
	switch rule.Freq {
	case "weekly":
		if rule.Monthday != nil {
			return nil
		}
		for _, d := range days {
			if d.ordinal {
				return nil
			}
			rule.Weekdays = append(rule.Weekdays, d.weekday)
		}
		slices.Sort(rule.Weekdays)
	case "monthly":
		if len(days) != 0 {
			if len(days) != 1 || rule.Monthday != nil {
				return nil
			}
			d := days[0]
			if !d.ordinal || d.nth != -1 && (d.nth < 1 || d.nth > 5) {
				return nil
			}
			rule.Nth, rule.NthWeekday = &d.nth, &d.weekday
		}
	case "daily", "yearly":
		if len(days) != 0 || rule.Monthday != nil {
			return nil
		}
	default:
		return nil
	}
	return &rule
}
