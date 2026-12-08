package hlc

import (
	"os"
	"strconv"
	"strings"
	"testing"
)

func TestNativeClockFixture(t *testing.T) {
	fixture, err := os.ReadFile("../../../test-fixtures/hlc.txt")
	if err != nil {
		t.Fatal(err)
	}
	clock := New("aaaaaaaaaaaa", "")
	for line := range strings.Lines(string(fixture)) {
		if strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Split(strings.TrimSuffix(line, "\n"), "|")
		switch fields[0] {
		case "tick":
			now, err := strconv.ParseUint(fields[1], 10, 64)
			if err != nil {
				t.Fatal(err)
			}
			if got := clock.Tick(now); got != fields[2] {
				t.Errorf("%s: got %q", line, got)
			}
		case "observe":
			clock.Observe(fields[1])
		case "valid", "invalid":
			if Valid(fields[1]) != (fields[0] == "valid") {
				t.Errorf("%s: unexpected validation result", line)
			}
		default:
			t.Fatalf("unknown clock fixture: %s", line)
		}
	}
}
