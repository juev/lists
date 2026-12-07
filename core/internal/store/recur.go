package store

import "time"

const dateLayout = "2006-01-02"

func (r repeat) nextOccurrence(current string, done time.Time) string {
	if r.Interval == nil || (r.Count != nil && *r.Count <= 1) {
		return ""
	}
	y, m, d := done.Date()
	done = time.Date(y, m, d, 0, 0, 0, 0, time.UTC)
	anchor := done
	if !r.FromDone && len(current) >= len(dateLayout) {
		if date, err := time.Parse(dateLayout, current[:len(dateLayout)]); err == nil {
			anchor = date
		}
	}
	next, ok := r.step(anchor)
	for guard := 0; ok && !next.After(done) && guard < 10_000; guard++ {
		next, ok = r.step(next)
	}
	if !ok {
		return ""
	}
	if r.Until != nil {
		if until, err := time.Parse(dateLayout, *r.Until); err == nil && next.After(until) {
			return ""
		}
	}
	return next.Format(dateLayout)
}

func mondayOne(date time.Time) int64 { return int64((date.Weekday()+6)%7 + 1) }

func (r repeat) step(from time.Time) (time.Time, bool) {
	interval := int64(max(1, *r.Interval))
	var days, months int64
	switch r.Freq {
	case "daily":
		days = interval
	case "weekly":
		days = 7 * interval
		first, next, weekday := int64(8), int64(8), mondayOne(from)
		for _, raw := range r.Weekdays {
			if raw == 0 || raw > 7 {
				continue
			}
			d := int64(raw)
			first = min(first, d)
			if d > weekday {
				next = min(next, d)
			}
		}
		if next < 8 {
			days = next - weekday
		} else if first < 8 {
			days += first - weekday
		}
	case "monthly":
		months = interval
	case "yearly":
		months = 12 * interval
	default:
		return time.Time{}, false
	}
	if months == 0 {
		if days > 366*10_000 {
			return time.Time{}, false
		}
		date := from.AddDate(0, 0, int(days))
		return date, date.Year() <= 9999
	}
	index := int64(from.Year())*12 + int64(from.Month()-1) + months
	if index >= 10_000*12 {
		return time.Time{}, false
	}
	year, month := int(index/12), time.Month(index%12+1)
	last := time.Date(year, month+1, 0, 0, 0, 0, 0, time.UTC).Day()
	day := from.Day()
	if r.Freq == "monthly" {
		if r.Nth != nil && r.NthWeekday != nil && *r.NthWeekday >= 1 && *r.NthWeekday <= 7 {
			first := time.Date(year, month, 1, 0, 0, 0, 0, time.UTC)
			hit := 1 + int((int64(*r.NthWeekday)-mondayOne(first)+7)%7)
			lastNth := (last - hit) / 7
			nth := lastNth
			if *r.Nth >= 0 {
				nth = min(int(max(1, *r.Nth)-1), lastNth)
			}
			day = hit + 7*nth
		} else if r.Monthday != nil {
			day = int(min(uint32(last), max(1, *r.Monthday)))
		}
	}
	return time.Date(year, month, min(day, last), 0, 0, 0, 0, time.UTC), true
}
