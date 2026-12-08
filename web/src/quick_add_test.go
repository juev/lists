package main

import (
	"testing"
	"time"
)

func TestQuickAddDateWords(t *testing.T) {
	today := time.Date(2026, 10, 5, 0, 0, 0, 0, time.UTC)
	for _, tc := range []struct{ text, title, due string }{
		{"отчёт в пятницу", "отчёт", "2026-10-09"},
		{"standup on Monday", "standup", "2026-10-12"},
		{"сравнить сегодня и завтра", "сравнить и завтра", "2026-10-05"},
		{"call at 9:05", "call", "2026-10-05T09:05"},
		{"визит 01.02", "визит", "2027-02-01"},
		{"визит 01.02.28", "визит", "2028-02-01"},
		{"релиз 45.13", "релиз 45.13", ""},
		{"archive 01.01.0001", "archive", "0001-01-01"},
	} {
		t.Run(tc.text, func(t *testing.T) {
			title, due, _, _, _ := parseQuickAdd(tc.text, today)
			if title != tc.title || due != tc.due {
				t.Fatalf("title/due = %q/%q, want %q/%q", title, due, tc.title, tc.due)
			}
		})
	}
}
