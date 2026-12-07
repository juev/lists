package store

import (
	"testing"
	"time"
)

func TestQuickAddUsesCivilDatesAndLeavesUnrecognizedTokens(t *testing.T) {
	today := civilDay(time.Date(2026, 10, 5, 23, 30, 0, 0, time.FixedZone("offset", -7*3600)))
	for _, tc := range []struct{ line, title, due string }{
		{"standup on monday", "standup", "2026-10-12"},
		{"报告 friday 10:00 !! #工作 @项目", "报告", "2026-10-09T10:00"},
		{"сравнить сегодня и завтра", "сравнить и завтра", "2026-10-05"},
		{"задача на послезавтра", "задача", "2026-10-07"},
		{"call at 9:05", "call", "2026-10-05T09:05"},
		{"визит 01.02", "визит", "2027-02-01"},
		{"визит 29.02 12:70", "визит 29.02 12:70", ""},
		{"Позвонить в банк", "Позвонить в банк", ""},
	} {
		got := parseQuickAdd(tc.line, today)
		if got.title != tc.title || got.due != tc.due {
			t.Errorf("%q: got title %q due %q, want %q and %q", tc.line, got.title, got.due, tc.title, tc.due)
		}
	}
}
