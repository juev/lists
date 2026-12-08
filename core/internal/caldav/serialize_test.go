package caldav

import (
	"reflect"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestSerializeCalendarKeepsForeignValues(t *testing.T) {
	raw := "BEGIN:VCALENDAR\nVERSION:2.0\nPRODID:-//Other//Client//EN\nBEGIN:VTODO\nUID:one\n" +
		"DESCRIPTION:" + strings.Repeat("тест 📌\\, ", 20) + "\nX-OTHER;X-P=\"a:b;c\":keep me\n" +
		"BEGIN:VALARM\nACTION:DISPLAY\nTRIGGER:-PT15M\nEND:VALARM\nEND:VTODO\nEND:VCALENDAR\n"
	calendar, err := ParseCalendar(raw)
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := SerializeCalendar(calendar)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(encoded, "\r\n ") || !strings.HasSuffix(encoded, "END:VCALENDAR\r\n") {
		t.Fatalf("missing folds or CRLF framing: %q", encoded)
	}
	for line := range strings.SplitSeq(encoded, "\r\n") {
		if len(line) > 75 || !utf8.ValidString(line) || strings.ContainsAny(line, "\r\n") {
			t.Fatalf("bad folded line: %q", line)
		}
	}
	got, err := ParseCalendar(encoded)
	if err != nil || !reflect.DeepEqual(got, calendar) {
		t.Fatalf("serialization changed properties or nested components: %+v (%v)", got, err)
	}
}

func TestSerializeCalendarRejectsNewlineInProperty(t *testing.T) {
	calendar := &Component{Name: "VCALENDAR", Properties: []Property{{Name: "X-OTHER", Value: "ordinary\r\nSUMMARY:injected"}}}
	if body, err := SerializeCalendar(calendar); err == nil || body != "" {
		t.Fatalf("unsafe property got serialized: %q (%v)", body, err)
	}
}
