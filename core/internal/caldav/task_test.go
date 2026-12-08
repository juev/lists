package caldav

import (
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
