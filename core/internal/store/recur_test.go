package store

import (
	"encoding/json"
	"testing"
	"time"
)

func TestNextOccurrenceMatchesRustCalendarCases(t *testing.T) {
	for _, tc := range []struct{ name, rule, current, done, next string }{
		{"daily", `{"freq":"daily","interval":3}`, "2026-10-05", "2026-10-05", "2026-10-08"},
		{"overdue", `{"freq":"weekly","interval":1}`, "2026-09-14", "2026-10-05", "2026-10-12"},
		{"completion anchor", `{"freq":"daily","interval":10,"from_done":true}`, "2026-09-01", "2026-10-05", "2026-10-15"},
		{"weekly in week", `{"freq":"weekly","interval":1,"weekdays":[5,2,1,8,0,2]}`, "2026-10-05", "2026-10-05", "2026-10-06"},
		{"weekly wrap", `{"freq":"weekly","interval":2,"weekdays":[4,2]}`, "2026-10-08", "2026-10-08", "2026-10-20"},
		{"month clamp", `{"freq":"monthly","interval":1,"monthday":31}`, "2026-01-31", "2026-01-31", "2026-02-28"},
		{"month restore", `{"freq":"monthly","interval":1,"monthday":31}`, "2026-02-28", "2026-02-28", "2026-03-31"},
		{"nth weekday", `{"freq":"monthly","interval":1,"nth":1,"nth_weekday":1}`, "2026-10-05", "2026-10-05", "2026-11-02"},
		{"missing fifth", `{"freq":"monthly","interval":1,"nth":5,"nth_weekday":1}`, "2026-11-30", "2026-11-30", "2026-12-28"},
		{"last weekday", `{"freq":"monthly","interval":1,"nth":-1,"nth_weekday":5}`, "2026-10-30", "2026-10-30", "2026-11-27"},
		{"leap year", `{"freq":"yearly","interval":1}`, "2028-02-29", "2028-02-29", "2029-02-28"},
		{"zero interval", `{"freq":"daily","interval":0}`, "", "2026-10-05", "2026-10-06"},
		{"count exhausted", `{"freq":"daily","interval":1,"count":1}`, "2026-10-05", "2026-10-05", ""},
		{"past until", `{"freq":"weekly","interval":1,"until":"2026-10-10"}`, "2026-10-05", "2026-10-05", ""},
		{"inclusive until", `{"freq":"daily","interval":1,"until":"2026-10-06"}`, "2026-10-05", "2026-10-05", "2026-10-06"},
		{"large interval", `{"freq":"daily","interval":4294967295}`, "2026-10-05", "2026-10-05", ""},
		{"date overflow", `{"freq":"daily","interval":1}`, "9999-12-31", "9999-12-31", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var r repeat
			if err := json.Unmarshal([]byte(tc.rule), &r); err != nil {
				t.Fatal(err)
			}
			done, err := time.Parse("2006-01-02", tc.done)
			if err != nil {
				t.Fatal(err)
			}
			if got := r.nextOccurrence(tc.current, done); got != tc.next {
				t.Fatalf("next occurrence = %q; want %q", got, tc.next)
			}
		})
	}
}
