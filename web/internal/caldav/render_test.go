package caldav

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestRenderTaskKeepsForeignCalendarData(t *testing.T) {
	const stamp = "000000000001-0000-aaaaaaaaaaaa"
	state := TaskState{Fields: TaskRegisters{}}
	for field, value := range map[string]string{
		"title": `"Go, title; with \\ and 😀"`, "notes": `"first\nsecond"`, "start": `"2099-01-30T08:00"`,
		"due": `"2099-01-31"`, "priority": `3`, "tag:go": `true`, "tag:removed": `false`, "parent": `"parent-id"`,
		"remind": `"2099-01-30T07:00"`, "done": `"2099-01-30T08:05"`, "wont": `"2099-01-30T08:05"`,
	} {
		state.Fields[field] = [2]json.RawMessage{json.RawMessage(value), json.RawMessage(`"` + stamp + `"`)}
	}
	base, err := ParseCalendar("BEGIN:VCALENDAR\nVERSION:2.0\nX-CALENDAR:keep\nBEGIN:VTODO\nUID:one\nSUMMARY:old\n" +
		"RELATED-TO;RELTYPE=SIBLING:other\nRELATED-TO:old-parent\nRRULE:FREQ=YEARLY;BYMONTH=7\n" +
		"X-FOREIGN;X-P=\"a:b\":keep\nBEGIN:VALARM\nACTION:DISPLAY\nTRIGGER:-PT5M\nEND:VALARM\nEND:VTODO\nEND:VCALENDAR\n")
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2099, 1, 30, 9, 0, 0, 0, time.UTC)
	got, err := RenderTask("one", state, base, now, nil)
	if err != nil {
		t.Fatal(err)
	}
	body, err := SerializeCalendar(got)
	if err != nil {
		t.Fatal(err)
	}
	for _, line := range []string{"X-CALENDAR:keep", `X-FOREIGN;X-P="a:b":keep`, "BEGIN:VALARM", "RELATED-TO;RELTYPE=SIBLING:other",
		"DTSTAMP:20990130T090000Z", "DUE;VALUE=DATE:20990131", "STATUS:CANCELLED", "COMPLETED:20990130T080500Z", "RRULE:FREQ=YEARLY;BYMONTH=7"} {
		if !strings.Contains(body, "\r\n"+line+"\r\n") {
			t.Errorf("missing %q", line)
		}
	}
	if strings.Contains(body, "old-parent") || strings.Contains(body, "PERCENT-COMPLETE") {
		t.Fatal("stale managed properties survived")
	}
	parsed, err := ParseCalendar(body)
	if err != nil {
		t.Fatal(err)
	}
	remote := ReadTask(parsed, time.UTC)
	if remote == nil || remote.Title != "Go, title; with \\ and 😀" || remote.Notes != "first\nsecond" || remote.Parent == nil ||
		*remote.Parent != "parent-id" || remote.Priority != 3 || !remote.Wont || !remote.ForeignRR ||
		!reflect.DeepEqual(remote.Tags, []string{"go"}) || !reflect.DeepEqual(remote.State, &state) {
		t.Fatalf("rendered values did not round-trip: %+v", remote)
	}
}

func TestRenderTaskOrdersNestedRegistersLikeRust(t *testing.T) {
	const stamp = `"000000000001-0000-aaaaaaaaaaaa"`
	state := TaskState{Fields: TaskRegisters{
		"undo": {json.RawMessage(`{"subtasks":{"😀":9007199254740993,"\ue000":1},"next_due":"2026-12-11"}`), json.RawMessage(stamp)},
	}}
	object, err := RenderTask("one", state, nil, time.Now(), nil)
	if err != nil {
		t.Fatal(err)
	}
	remote := ReadTask(object, time.UTC)
	if remote == nil || remote.State == nil {
		t.Fatal("missing rendered task state")
	}
	const want = `{"next_due":"2026-12-11","subtasks":{"` + "\ue000" + `":1,"😀":9007199254740993}}`
	if got := string(remote.State.Fields["undo"][0]); got != want {
		t.Fatalf("nested register serialization: %s", got)
	}
}
