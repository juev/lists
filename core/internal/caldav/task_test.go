package caldav

import (
	"encoding/base64"
	"encoding/json"
	"os"
	"reflect"
	"testing"
	"time"
)

func TestReadTaskMatchesRustReference(t *testing.T) {
	data, err := os.ReadFile("testdata/standard.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Name, Body string
		Want       *RemoteTask
	}
	if err := json.Unmarshal(data, &cases); err != nil {
		t.Fatal(err)
	}
	zone, err := time.LoadLocation("Europe/Berlin")
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range cases {
		t.Run(tc.Name, func(t *testing.T) {
			calendar, err := ParseCalendar(tc.Body)
			if err != nil {
				t.Fatal(err)
			}
			if got := ReadTask(calendar, zone); !reflect.DeepEqual(got, tc.Want) {
				actual, _ := json.Marshal(got)
				want, _ := json.Marshal(tc.Want)
				t.Fatalf("got %s, want %s", actual, want)
			}
		})
	}
}

func TestReadTaskRecurrenceMatchesRust(t *testing.T) {
	data, err := os.ReadFile("testdata/recurrence.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Raw, Canonical *string
		Foreign        bool
	}
	if err := json.Unmarshal(data, &cases); err != nil {
		t.Fatal(err)
	}
	for i, tc := range cases {
		body := "BEGIN:VCALENDAR\nBEGIN:VTODO\nUID:fixture\n"
		if tc.Raw != nil {
			body += "RRULE:" + *tc.Raw + "\n"
		}
		calendar, err := ParseCalendar(body + "END:VTODO\nEND:VCALENDAR\n")
		if err != nil {
			t.Fatal(err)
		}
		got := ReadTask(calendar, time.UTC)
		if got == nil || !reflect.DeepEqual(got.RRule, tc.Canonical) || got.ForeignRR != tc.Foreign {
			t.Errorf("fixture %d: wrong canonical recurrence or foreign flag", i+1)
		}
	}
}

func TestReadTaskStateMatchesRust(t *testing.T) {
	data, err := os.ReadFile("testdata/state.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Name string
		Body json.RawMessage
		Want any
	}
	if err := json.Unmarshal(data, &cases); err != nil {
		t.Fatal(err)
	}
	for _, tc := range cases {
		t.Run(tc.Name, func(t *testing.T) {
			payload := tc.Body
			if len(payload) > 0 && payload[0] == '"' {
				var raw string
				if err := json.Unmarshal(payload, &raw); err != nil {
					t.Fatal(err)
				}
				payload = []byte(raw)
			}
			body := "BEGIN:VCALENDAR\nBEGIN:VTODO\nUID:fixture\nX-LISTS-STATE:" + base64.StdEncoding.EncodeToString(payload) + "\nEND:VTODO\nEND:VCALENDAR\n"
			parsed, err := ParseCalendar(body)
			if err != nil {
				t.Fatal(err)
			}
			got, err := json.Marshal(ReadTask(parsed, time.UTC).State)
			var decoded any
			if err != nil || json.Unmarshal(got, &decoded) != nil || !reflect.DeepEqual(decoded, tc.Want) {
				t.Fatalf("unexpected state: %s", got)
			}
		})
	}
}
