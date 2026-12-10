package caldav

import (
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestDiscoverViaPrincipal(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		u, _, ok := r.BasicAuth()
		if r.Method != "PROPFIND" || !ok || u != "fixture" {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		w.WriteHeader(http.StatusMultiStatus)
		fmt.Fprint(w, `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:a="http://apple.com/ns/ical/">`)
		switch r.URL.Path {
		case "/":
			fmt.Fprint(w, `<d:response><d:href>/</d:href><d:propstat><d:prop><d:current-user-principal><d:href>/principals/fixture/</d:href></d:current-user-principal></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`)
		case "/principals/fixture/":
			fmt.Fprint(w, `<d:response><d:href>/principals/fixture/</d:href><d:propstat><d:prop><c:calendar-home-set><d:href>/cal/fixture/</d:href></c:calendar-home-set></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`)
		case "/cal/fixture/":
			if r.Header.Get("Depth") != "1" {
				t.Error("the home was not listed at depth one")
			}
			fmt.Fprint(w, `<d:response><d:href>/cal/fixture/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`)
			for _, fixture := range []struct{ name, comp, status string }{{"tasks", "vtodo", "200 OK"}, {"events", "VEVENT", "200 OK"}, {"hidden", "VTODO", "403 Forbidden"}} {
				fmt.Fprintf(w, `<d:response><d:href>/cal/fixture/%s/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/><c:calendar/></d:resourcetype><d:displayname>Дела &amp; дом</d:displayname><a:calendar-color>#aabbcc</a:calendar-color><c:supported-calendar-component-set><c:comp name="%s"/></c:supported-calendar-component-set></d:prop><d:status>HTTP/1.1 %s</d:status></d:propstat></d:response>`, fixture.name, fixture.comp, fixture.status)
			}
		default:
			t.Errorf("unexpected request to %s", r.URL.Path)
		}
		fmt.Fprint(w, `</d:multistatus>`)
	}))
	defer server.Close()
	home, got, err := Discover(t.Context(), server.URL, "fixture", "")
	want := []Calendar{{Href: "/cal/fixture/tasks/", Name: "Дела & дом", Color: "#aabbcc"}}
	if err != nil || home != "/cal/fixture/" || !reflect.DeepEqual(got, want) {
		t.Fatalf("discovered %q %+v: %v", home, got, err)
	}
}

func TestDiscoverDoesNotLeaveOrigin(t *testing.T) {
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Error("discovery sent a request to another origin")
		w.WriteHeader(http.StatusForbidden)
	}))
	defer other.Close()
	for _, redirect := range []bool{false, true} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if redirect {
				http.Redirect(w, r, other.URL, http.StatusTemporaryRedirect)
				return
			}
			w.WriteHeader(http.StatusMultiStatus)
			fmt.Fprintf(w, `<d:multistatus xmlns:d="DAV:"><d:response><d:href>/</d:href><d:propstat><d:prop><d:current-user-principal><d:href>%s</d:href></d:current-user-principal></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`, other.URL)
		}))
		_, _, err := Discover(t.Context(), server.URL, "fixture", "")
		server.Close()
		if err == nil {
			t.Fatal("discovery accepted a cross-origin reference")
		}
	}
}

func TestDiscoverRadicale(t *testing.T) {
	base := os.Getenv("LISTS_CALDAV_FIXTURE_URL")
	if base == "" {
		t.Skip("set LISTS_CALDAV_FIXTURE_URL, LISTS_CALDAV_USER and LISTS_CALDAV_PASSWORD for a disposable Radicale server")
	}
	if !strings.HasPrefix(base, "http://127.0.0.1:") || strings.Count(base, "/") != 3 || strings.ContainsAny(base, "@?#") {
		t.Fatal("fixture is not a loopback origin")
	}
	user, password := os.Getenv("LISTS_CALDAV_USER"), os.Getenv("LISTS_CALDAV_PASSWORD")
	if home, calendars, err := Discover(t.Context(), base, user, password); err != nil || home != "/"+user+"/" || len(calendars) != 0 {
		t.Fatalf("empty Radicale home: %q %+v: %v", home, calendars, err)
	}
	for _, fixture := range []struct{ name, comp string }{{"Tasks", "VTODO"}, {"Events", "VEVENT"}} {
		body := fmt.Sprintf(`<c:mkcalendar xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:set><d:prop><d:displayname>%s</d:displayname><c:supported-calendar-component-set><c:comp name="%s"/></c:supported-calendar-component-set></d:prop></d:set></c:mkcalendar>`, fixture.name, fixture.comp)
		r, err := http.NewRequestWithContext(t.Context(), "MKCALENDAR", base+user+"/"+fixture.name+"/", strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		r.SetBasicAuth(user, password)
		r.Header.Set("Content-Type", "application/xml")
		client := &http.Client{Timeout: 5 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
		resp, err := client.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		if resp.StatusCode != http.StatusCreated {
			diagnostic, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
			resp.Body.Close()
			t.Fatalf("seeding %s: HTTP %d: %q", fixture.name, resp.StatusCode, diagnostic)
		}
		resp.Body.Close()
	}
	home, calendars, err := Discover(t.Context(), base, user, password)
	if err != nil || home != "/"+user+"/" || !reflect.DeepEqual(calendars, []Calendar{{Href: home + "Tasks/", Name: "Tasks"}}) {
		t.Fatalf("Radicale returned %q %+v: %v", home, calendars, err)
	}
	if _, _, err := Discover(t.Context(), base, user, "wrong-"+password); err == nil || !strings.Contains(err.Error(), "401") || strings.Contains(err.Error(), password) {
		t.Fatal("missing redacted authentication refusal")
	}
	for _, fixture := range []struct{ calendar, kind, details string }{
		{"Tasks", "VTODO", "DUE;VALUE=DATE:20271209\r\n"},
		{"Events", "VEVENT", "DTSTART:20271209T120000Z\r\n"},
	} {
		const item = "read%20back.ics"
		href := home + fixture.calendar + "/"
		body := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Lists test//EN\r\nBEGIN:" + fixture.kind +
			"\r\nUID:discovery-fixture\r\nDTSTAMP:20271201T120000Z\r\nSUMMARY:Calendar fixture\r\n" + fixture.details +
			"END:" + fixture.kind + "\r\nEND:VCALENDAR\r\n"
		req, err := http.NewRequestWithContext(t.Context(), "PUT", strings.TrimSuffix(base, "/")+href+item, strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		req.SetBasicAuth(user, password)
		req.Header.Set("Content-Type", "text/calendar")
		fixtureHTTP := &http.Client{Timeout: 5 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
		res, err := fixtureHTTP.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != 201 {
			t.Fatalf("seeding %s: HTTP %d", fixture.kind, res.StatusCode)
		}
		objects, err := ListObjects(t.Context(), base, user, password, href)
		if err != nil || len(objects) != 1 || objects[0].Href != href+item || objects[0].ETag == "" {
			t.Fatalf("listing %s: %+v (%v)", fixture.kind, objects, err)
		}
		got, etag, err := GetObject(t.Context(), base, user, password, objects[0].Href)
		if err != nil || etag != objects[0].ETag || !strings.Contains(got, "BEGIN:"+fixture.kind+"\r\n") || !strings.Contains(got, fixture.details) {
			t.Fatalf("reading %s: ETag %q (%v)", fixture.kind, etag, err)
		}
		parsed, err := ParseCalendar(got)
		if err != nil || len(parsed.Children) != 1 || parsed.Children[0].Name != fixture.kind {
			t.Fatalf("parsing %s: %+v (%v)", fixture.kind, parsed, err)
		}
		_, _, err = GetObject(t.Context(), base, user, password, href+"missing.ics")
		if !os.IsNotExist(err) {
			t.Fatalf("missing object in %s: %v", fixture.calendar, err)
		}
	}
}

func TestGetObjectRejectsOversizeAndInvalidText(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/bad.ics":
			w.Write([]byte{0xff})
		case "/large.ics":
			block := slices.Repeat([]byte{'x'}, 1<<20)
			for range 33 {
				if _, err := w.Write(block); err != nil {
					return
				}
			}
		}
	}))
	defer server.Close()
	for _, tc := range []struct{ path, problem string }{{"/bad.ics", "UTF-8"}, {"/large.ics", "size limit"}} {
		got, _, err := GetObject(t.Context(), server.URL, "", "", tc.path)
		if got != "" || err == nil || !strings.Contains(err.Error(), tc.problem) {
			t.Fatalf("did not reject %s: length %d, %v", tc.path, len(got), err)
		}
	}
}

func TestListObjectsDoesNotTreatRefusedEntriesAsMissing(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "PROPFIND" || r.Header.Get("Depth") != "1" || r.URL.Path != "/cal/" {
			t.Error("collection was not listed with depth-one PROPFIND")
		}
		w.WriteHeader(http.StatusMultiStatus)
		fmt.Fprint(w, `<d:multistatus xmlns:d="DAV:">
<d:response><d:href>/cal/visible.ics</d:href><d:propstat><d:prop><d:resourcetype/><d:getetag>"visible"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
<d:response><d:href>/cal/forbidden.ics</d:href><d:status>HTTP/1.1 403 Forbidden</d:status></d:response>
</d:multistatus>`)
	}))
	defer server.Close()
	got, err := ListObjects(t.Context(), server.URL, "", "", "/cal/")
	if err == nil || len(got) != 0 {
		t.Fatalf("incomplete listing was reported as success: %+v (%v)", got, err)
	}
}

func TestListObjectsRequiresConfirmationOfTheCalendar(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusMultiStatus)
		fmt.Fprint(w, `<d:multistatus xmlns:d="DAV:"/>`)
	}))
	defer server.Close()
	if got, err := ListObjects(t.Context(), server.URL, "", "", "/cal/"); err == nil || len(got) != 0 {
		t.Fatalf("an empty multistatus was treated as an empty collection: %+v (%v)", got, err)
	}
}
