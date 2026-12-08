package caldav

import (
	"slices"
	"strconv"
	"strings"
	"time"
)

type Repeat struct {
	Freq       string   `json:"freq"`
	Interval   *uint32  `json:"interval"`
	Weekdays   []uint32 `json:"weekdays,omitempty"`
	Monthday   *uint32  `json:"monthday,omitempty"`
	Nth        *int32   `json:"nth,omitempty"`
	NthWeekday *uint32  `json:"nth_weekday,omitempty"`
	FromDone   bool     `json:"from_done"`
	Count      *uint32  `json:"count,omitempty"`
	Until      *string  `json:"until,omitempty"`
}

var weekdays = [...]string{"MO", "TU", "WE", "TH", "FR", "SA", "SU"}

// ParseRRule accepts the iCalendar subset representable by Lists repeats.
func ParseRRule(value string) *Repeat {
	interval := uint32(1)
	rule := Repeat{Interval: &interval}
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
			switch rule.Freq {
			case "daily", "weekly", "monthly", "yearly":
			default:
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
			text := date.Format(time.DateOnly)
			rule.Until = &text
		case "BYDAY":
			for raw := range strings.SplitSeq(val, ",") {
				if len(raw) < 2 {
					return nil
				}
				prefix, suffix := raw[:len(raw)-2], strings.ToUpper(raw[len(raw)-2:])
				day := slices.Index(weekdays[:], suffix)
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

// RRule returns the standard representation of a parsed or stored Lists repeat.
func (r *Repeat) RRule() string {
	if r == nil || r.Interval == nil {
		return ""
	}
	switch r.Freq {
	case "daily", "weekly", "monthly", "yearly":
	default:
		return ""
	}
	parts := []string{"FREQ=" + strings.ToUpper(r.Freq)}
	if *r.Interval > 1 {
		parts = append(parts, "INTERVAL="+strconv.FormatUint(uint64(*r.Interval), 10))
	}
	switch r.Freq {
	case "weekly":
		var present [7]bool
		for _, day := range r.Weekdays {
			if day >= 1 && day <= 7 {
				present[day-1] = true
			}
		}
		var names []string
		for i, name := range weekdays {
			if present[i] {
				names = append(names, name)
			}
		}
		if len(names) > 0 {
			parts = append(parts, "BYDAY="+strings.Join(names, ","))
		}
	case "monthly":
		if r.Nth != nil && r.NthWeekday != nil && *r.NthWeekday >= 1 && *r.NthWeekday <= 7 {
			nth := int64(-1)
			if *r.Nth >= 0 {
				nth = int64(min(5, max(1, *r.Nth)))
			}
			parts = append(parts, "BYDAY="+strconv.FormatInt(nth, 10)+weekdays[*r.NthWeekday-1])
		} else if r.Monthday != nil && *r.Monthday >= 1 && *r.Monthday <= 31 {
			day := int64(*r.Monthday)
			if day == 31 {
				day = -1
			}
			parts = append(parts, "BYMONTHDAY="+strconv.FormatInt(day, 10))
		}
	}
	if r.Count != nil {
		parts = append(parts, "COUNT="+strconv.FormatUint(uint64(*r.Count), 10))
	}
	if r.Until != nil {
		if until, err := time.Parse(time.DateOnly, *r.Until); err == nil {
			parts = append(parts, "UNTIL="+until.Format("20060102"))
		}
	}
	return strings.Join(parts, ";")
}
