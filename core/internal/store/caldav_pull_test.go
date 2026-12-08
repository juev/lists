package store

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
)

func TestCalDAVPullCachesAndRecoversUnreadableObjects(t *testing.T) {
	db, _, now := undoFixture(t)
	ctx := t.Context()
	const calendar = "/fixture/lists-inbox/"
	var gets atomic.Int32
	var repaired atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "PROPFIND" && r.URL.Path == calendar {
			w.WriteHeader(http.StatusMultiStatus)
			fmt.Fprint(w, `<d:multistatus xmlns:d="DAV:">`)
			for _, item := range []string{"task.ics", "foreign.ics", "broken.ics"} {
				version := 1
				if item == "broken.ics" && repaired.Load() {
					version = 2
				}
				fmt.Fprintf(w, `<d:response><d:href>%s%s</d:href><d:propstat><d:prop><d:getetag>"v%d"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`, calendar, item, version)
			}
			fmt.Fprint(w, `</d:multistatus>`)
			return
		}
		if r.Method != http.MethodGet {
			t.Errorf("unexpected method %s", r.Method)
			w.WriteHeader(405)
			return
		}
		gets.Add(1)
		switch r.URL.Path {
		case calendar + "task.ics":
			w.Header().Set("ETag", `"v1"`)
			fmt.Fprint(w, "BEGIN:VCALENDAR\nBEGIN:VTODO\nUID:known\nSUMMARY:Known task\nEND:VTODO\nEND:VCALENDAR\n")
		case calendar + "foreign.ics":
			w.Header().Set("ETag", `"v1"`)
			fmt.Fprint(w, "BEGIN:VCALENDAR\nBEGIN:VEVENT\nUID:foreign\nEND:VEVENT\nEND:VCALENDAR\n")
		case calendar + "broken.ics":
			if repaired.Load() {
				w.Header().Set("ETag", `"v2"`)
				fmt.Fprint(w, "BEGIN:VCALENDAR\nBEGIN:VTODO\nUID:fixed\nSUMMARY:Fixed task\nEND:VTODO\nEND:VCALENDAR\n")
			} else {
				w.Header().Set("ETag", `"v1"`)
				fmt.Fprint(w, "not a calendar")
			}
		default:
			t.Errorf("unexpected path %s", r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	defer server.Close()
	for i, want := range []struct {
		pulled int
		gets   int32
	}{{1, 3}, {0, 3}, {1, 4}} {
		if i == 2 {
			repaired.Store(true)
		}
		count, listed, err := pullCalDAVCalendar(ctx, db, nil, server.URL, "", "", calendar, "inbox", now)
		if err != nil || len(listed) != 3 || count != want.pulled || gets.Load() != want.gets {
			t.Fatalf("pass %d: pulled %d, listed %d with %d GETs (%v), want %+v", i, count, len(listed), gets.Load(), err, want)
		}
		var uid, problem string
		if err := db.QueryRow(`SELECT uid,coalesce(problem,'') FROM caldav_items WHERE href=?`, calendar+"broken.ics").Scan(&uid, &problem); err != nil || (i < 2 && (uid != "" || problem == "")) || (i == 2 && (uid != "fixed" || problem != "")) {
			t.Fatalf("pass %d: cached uid/problem %q/%q (%v)", i, uid, problem, err)
		}
	}
	var uid string
	if err := db.QueryRow(`SELECT uid FROM caldav_items WHERE href=? AND problem IS NULL`, calendar+"foreign.ics").Scan(&uid); err != nil || uid != "" {
		t.Fatalf("foreign event cached as task: %q (%v)", uid, err)
	}
}
