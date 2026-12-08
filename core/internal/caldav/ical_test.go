package caldav

import (
	"strings"
	"testing"
)

func TestParseCalendarRetainsForeignPropertiesAndComponents(t *testing.T) {
	body := "begin:vcalendar\r\nVERSION:2.0\r\nBEGIN:VTODO\r\nUID:t-1\r\n" +
		"summary;X-LABEL=\"семья;дом:работа\":Длинное \\n\r\n\tназвание\r\n" +
		"X-FOREIGN;UNQUOTED=value:as-is\\,still-raw\r\nBEGIN:VALARM\r\nACTION:DISPLAY\r\nEND:VALARM\r\n" +
		"END:VTODO\r\nBEGIN:VEVENT\r\nUID:untouched\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
	c, err := ParseCalendar(body)
	if err != nil || c.Name != "VCALENDAR" || len(c.Children) != 2 {
		t.Fatalf("calendar structure: %+v (%v)", c, err)
	}
	todo := c.Children[0]
	if todo.Name != "VTODO" || len(todo.Properties) != 3 || len(todo.Children) != 1 || todo.Children[0].Name != "VALARM" || c.Children[1].Name != "VEVENT" {
		t.Fatalf("component structure: %+v", todo)
	}
	p := todo.Properties[1]
	if p.Name != "SUMMARY" || len(p.Params) != 1 || p.Params[0] != (Parameter{"X-LABEL", `"семья;дом:работа"`}) || p.Value != `Длинное \nназвание` {
		t.Fatalf("folded property: %+v", p)
	}
	if p := todo.Properties[2]; p.Name != "X-FOREIGN" || p.Value != `as-is\,still-raw` {
		t.Fatalf("foreign property: %+v", p)
	}
}

func TestParseCalendarRejectsIncompleteOrAmbiguousObjects(t *testing.T) {
	for _, body := range []string{
		"BEGIN:VCALENDAR\nBEGIN:VTODO\nEND:VCALENDAR\nEND:VTODO\n",
		"BEGIN:VCALENDAR\nVERSION:2.0\n",
		"BEGIN:VCALENDAR\nEND:VCALENDAR\nBEGIN:VCALENDAR\nEND:VCALENDAR\n",
		" BEGIN:VCALENDAR\nEND:VCALENDAR\n",
		"BEGIN:VCALENDAR\nSUMMARY;X=\"not closed:text\nEND:VCALENDAR\n",
		"BEGIN:VCALENDAR\nSUMMARY:embedded\rnewline\nEND:VCALENDAR\n",
		"BEGIN:VCALENDAR\n" + strings.Repeat("BEGIN:X\n", 40) + strings.Repeat("END:X\n", 40) + "END:VCALENDAR\n",
	} {
		if got, err := ParseCalendar(body); err == nil || got != nil {
			t.Fatalf("accepted malformed iCalendar: %q", body)
		}
	}
}

func TestParseCalendarBoundsStructuralAllocation(t *testing.T) {
	for _, body := range []string{
		"BEGIN:VCALENDAR\n" + strings.Repeat("X:A\n", 65536) + "END:VCALENDAR\n",
		"BEGIN:VCALENDAR\nX" + strings.Repeat(";P=1", 65536) + ":A\nEND:VCALENDAR\n",
	} {
		if got, err := ParseCalendar(body); err == nil || got != nil {
			t.Fatal("accepted an iCalendar object exceeding the structural limit")
		}
	}
}
