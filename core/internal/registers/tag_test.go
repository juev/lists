package registers

import (
	"strings"
	"testing"
)

func TestTagFieldCompatibility(t *testing.T) {
	for _, tc := range []struct {
		name          string
		stored, typed bool
	}{
		{"", false, false},
		{strings.Repeat("x", 196), true, true},
		{strings.Repeat("я", 98), true, true},
		{strings.Repeat("x", 197), false, false},
		{strings.Repeat("я", 99), false, false},
		{"two words", true, false},
		{"two\u00a0words", true, false},
		{"\xff", false, false},
	} {
		for _, c := range []struct{ typed, want bool }{{false, tc.stored}, {true, tc.typed}} {
			field, err := TagField(tc.name, c.typed)
			if (err == nil) != c.want || c.want && field != "tag:"+tc.name {
				t.Errorf("TagField(%q, %v)=(%q, %v); want acceptance %v", tc.name, c.typed, field, err, c.want)
			}
		}
	}
}
