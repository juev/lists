package caldav

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestUpdateCalendarRejectsFailedStandardPropstat(t *testing.T) {
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.WriteHeader(http.StatusMultiStatus)
		io.WriteString(w, `<d:multistatus xmlns:d="DAV:"><d:response><d:href>/fixture/tasks/</d:href><d:propstat><d:prop><d:displayname/></d:prop><d:status>HTTP/1.1 403 Forbidden</d:status></d:propstat></d:response></d:multistatus>`)
	}))
	defer server.Close()
	if err := UpdateCalendar(t.Context(), server.URL, "", "", "/fixture/tasks/", "New name", "", "fixture"); err == nil || calls.Load() != 1 {
		t.Fatalf("failed standard property was treated as a successful update: %v, calls=%d", err, calls.Load())
	}
}

func TestCreateCalendarKeepsStandardPropertiesWhenCustomStateIsUnsupported(t *testing.T) {
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(r.Body)
		if err != nil || r.URL.Path != "/fixture/new/" {
			t.Errorf("unexpected calendar request: %s %v", r.URL.Path, err)
		}
		switch calls.Add(1) {
		case 1:
			if r.Method != "MKCALENDAR" || r.Header.Get("If-None-Match") != "*" ||
				!strings.Contains(string(body), `>A &amp; &lt;B&gt;</d:displayname>`) || !strings.Contains(string(body), `name="VTODO"`) {
				t.Error("calendar create lost escaping, type, or precondition")
			}
			w.WriteHeader(http.StatusCreated)
		case 2:
			if r.Method != "PROPPATCH" || !strings.Contains(string(body), `<l:state>fixture</l:state>`) {
				t.Error("missing attempt to store optional collection state")
			}
			w.WriteHeader(http.StatusForbidden)
		default:
			t.Error("unexpected calendar request")
			w.WriteHeader(http.StatusPreconditionFailed)
		}
	}))
	defer server.Close()
	href, err := CreateCalendar(t.Context(), server.URL, "", "", "/fixture/", "new", "A & <B>", "", "fixture")
	if err != nil || href != "/fixture/new/" || calls.Load() != 2 {
		t.Fatalf("custom refusal blocked standard calendar: %q (%v), requests=%d", href, err, calls.Load())
	}
}

func TestCollectionMissingRequiresExplicitDepthZeroNotFound(t *testing.T) {
	for _, status := range []int{404, 207, 302, 401, 403, 500} {
		t.Run(http.StatusText(status), func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != "PROPFIND" || r.URL.Path != "/fixture/tasks/" || r.Header.Get("Depth") != "0" {
					t.Errorf("unexpected probe: %s %s depth=%q", r.Method, r.URL.Path, r.Header.Get("Depth"))
				}
				w.Header().Set("Location", "/elsewhere/")
				w.WriteHeader(status)
				if status == http.StatusMultiStatus {
					io.WriteString(w, `<d:multistatus xmlns:d="DAV:"><d:response><d:href>/fixture/tasks/</d:href><d:status>HTTP/1.1 404 Not Found</d:status></d:response></d:multistatus>`)
				}
			}))
			defer server.Close()
			missing, err := CollectionMissing(t.Context(), server.URL, "", "", "/fixture/tasks/")
			if missing != (status == http.StatusNotFound) || (err != nil) != (status != http.StatusNotFound && status != http.StatusMultiStatus) {
				t.Fatalf("HTTP %d: missing=%v, err=%v", status, missing, err)
			}
		})
	}
}

func TestDeleteEmptyCalendarRequiresConfirmedEmptyVersion(t *testing.T) {
	const (
		href  = "/fixture/tasks/"
		etag  = `"calendar-version"`
		start = `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">`
		end   = `</d:multistatus>`
		own   = `<d:response><d:href>` + href + `</d:href><d:propstat><d:prop>` +
			`<d:resourcetype><d:collection/><c:calendar/></d:resourcetype><d:getetag>` + etag +
			`</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`
		empty = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Lists//Fixture//EN\r\nEND:VCALENDAR\r\n"
		event = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:foreign\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
	)
	for _, tt := range []struct {
		name        string
		listing     string
		getStatus   int
		getTag      string
		body        string
		delStatus   int
		wantDeleted bool
		wantErr     bool
	}{
		{name: "empty", listing: own, getStatus: 200, getTag: etag, body: empty, delStatus: 204, wantDeleted: true},
		{name: "concurrent insert after GET", listing: own, getStatus: 200, getTag: etag, body: empty, delStatus: 412},
		{name: "concurrent disappearance", listing: own, getStatus: 200, getTag: etag, body: empty, delStatus: 404},
		{name: "foreign object", listing: own + `<d:response><d:href>` + href + `event.ics</d:href><d:status>HTTP/1.1 200 OK</d:status></d:response>`},
		{name: "foreign subcollection", listing: own + `<d:response><d:href>` + href + `nested/</d:href><d:status>HTTP/1.1 200 OK</d:status></d:response>`},
		{name: "unreadable member", listing: own + `<d:response><d:href>` + href + `unreadable.ics</d:href><d:status>HTTP/1.1 403 Forbidden</d:status></d:response>`},
		{name: "empty multistatus"},
		{name: "wrong collection", listing: strings.Replace(own, href, "/elsewhere/", 1), wantErr: true},
		{name: "truncated listing", listing: strings.Replace(own, "200 OK", "507 Insufficient Storage", 1)},
		{name: "failed collection row", listing: strings.Replace(own, `</d:response>`, `<d:status>HTTP/1.1 507 Insufficient Storage</d:status></d:response>`, 1), wantErr: true},
		{name: "missing ETag", listing: strings.Replace(own, etag, "", 1)},
		{name: "weak ETag", listing: strings.Replace(own, etag, `W/`+etag, 1)},
		{name: "no collection export", listing: own, getStatus: 405},
		{name: "export has no ETag", listing: own, getStatus: 200, body: empty},
		{name: "export ETag changed", listing: own, getStatus: 200, getTag: `"different"`, body: empty},
		{name: "insert during listing", listing: own, getStatus: 200, getTag: etag, body: event},
		{name: "unreadable export", listing: own, getStatus: 200, getTag: etag, body: "invalid iCalendar"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			var listed, exported, deleted atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != href {
					t.Errorf("unexpected request target: %s", r.URL.Path)
				}
				switch r.Method {
				case "PROPFIND":
					listed.Add(1)
					if r.Header.Get("Depth") != "1" {
						t.Errorf("expected depth-one listing; got %q", r.Header.Get("Depth"))
					}
					w.WriteHeader(http.StatusMultiStatus)
					io.WriteString(w, start+tt.listing+end)
				case http.MethodGet:
					if tt.getStatus == 0 || listed.Load() != 1 {
						t.Error("GET without a verified empty listing")
						w.WriteHeader(http.StatusInternalServerError)
						return
					}
					exported.Add(1)
					w.Header().Set("Content-Type", "text/calendar; charset=utf-8")
					if tt.getTag != "" {
						w.Header().Set("ETag", tt.getTag)
					}
					w.WriteHeader(tt.getStatus)
					io.WriteString(w, tt.body)
				case http.MethodDelete:
					deleted.Add(1)
					if tt.delStatus == 0 || exported.Load() != 1 || r.Header.Get("If-Match") != etag {
						t.Errorf("unsafe collection DELETE: If-Match=%q", r.Header.Get("If-Match"))
						w.WriteHeader(http.StatusPreconditionFailed)
						return
					}
					w.WriteHeader(tt.delStatus)
				default:
					t.Errorf("unexpected request method: %s", r.Method)
					w.WriteHeader(http.StatusMethodNotAllowed)
				}
			}))
			defer server.Close()
			removed, err := DeleteEmptyCalendar(t.Context(), server.URL, "", "", href)
			if removed != tt.wantDeleted || (err != nil) != tt.wantErr {
				t.Fatalf("removed=%v, err=%v; want removed=%v, error=%v", removed, err, tt.wantDeleted, tt.wantErr)
			}
			if listed.Load() != 1 || (exported.Load() == 1) != (tt.getStatus != 0) || (deleted.Load() == 1) != (tt.delStatus != 0) {
				t.Fatalf("unexpected requests: listings=%d exports=%d deletes=%d", listed.Load(), exported.Load(), deleted.Load())
			}
		})
	}
}
