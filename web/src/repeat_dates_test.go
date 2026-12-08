package main

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/juev/lists/web/internal/store"
)

func TestNextOccurrenceRustVectors(t *testing.T) {
	for _, c := range []struct{ name, rule, current, today, want string }{
		{"daily", `{"freq":"daily","interval":3}`, "2026-10-05", "2026-10-05", "2026-10-08"},
		{"overdue weekly", `{"freq":"weekly","interval":1}`, "2026-09-14", "2026-10-05", "2026-10-12"},
		{"completion anchor", `{"freq":"daily","interval":10,"from_done":true}`, "2026-09-01", "2026-10-05", "2026-10-15"},
		{"within week", `{"freq":"weekly","interval":2,"weekdays":[4,2,2,8]}`, "2026-10-05", "2026-10-05", "2026-10-06"},
		{"across weeks", `{"freq":"weekly","interval":2,"weekdays":[4,2,2,8]}`, "2026-10-08", "2026-10-08", "2026-10-20"},
		{"clamp month end", `{"freq":"monthly","interval":1,"monthday":31}`, "2026-01-31", "2026-01-31", "2026-02-28"},
		{"restore month end", `{"freq":"monthly","interval":1,"monthday":31}`, "2026-02-28", "2026-02-28", "2026-03-31"},
		{"fifth weekday fallback", `{"freq":"monthly","interval":1,"nth":5,"nth_weekday":1}`, "2026-11-30", "2026-11-30", "2026-12-28"},
		{"leap day", `{"freq":"yearly","interval":1}`, "2028-02-29", "2028-02-29", "2029-02-28"},
		{"count exhausted", `{"freq":"daily","interval":1,"count":1}`, "2026-10-05", "2026-10-05", ""},
		{"past until", `{"freq":"weekly","interval":1,"until":"2026-10-10"}`, "2026-10-05", "2026-10-05", ""},
		{"huge interval", `{"freq":"daily","interval":4294967295}`, "2026-10-05", "2026-10-05", ""},
	} {
		t.Run(c.name, func(t *testing.T) {
			var rule store.RepeatRule
			if err := json.Unmarshal([]byte(c.rule), &rule); err != nil {
				t.Fatal(err)
			}
			parse := func(value string) time.Time {
				d, err := time.Parse(time.DateOnly, value)
				if err != nil {
					t.Fatal(err)
				}
				return d
			}
			next, ok := nextOccurrence(rule, parse(c.current), parse(c.today))
			if ok != (c.want != "") || (ok && next.Format(time.DateOnly) != c.want) {
				t.Fatalf("next occurrence = %s (%t), want %q", next, ok, c.want)
			}
		})
	}
}
