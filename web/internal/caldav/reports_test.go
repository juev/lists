package caldav

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
)

const (
	reportOpen  = `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">`
	reportClose = `</d:multistatus>`
	reportGone  = `<d:response><d:href>/cal/gone.ics</d:href><d:status>HTTP/1.1 404 Not Found</d:status></d:response>`
	reportNext  = `<d:sync-token>http://test.invalid/sync/next</d:sync-token>`
)

func TestCalendarsAtReadsStampsInOneRequest(t *testing.T) {
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		body, err := io.ReadAll(r.Body)
		if err != nil || r.Method != "PROPFIND" || r.URL.EscapedPath() != "/saved%20home/" || r.Header.Get("Depth") != "1" ||
			!strings.Contains(string(body), `<cs:getctag xmlns:cs="http://calendarserver.org/ns/"/>`) || !strings.Contains(string(body), "<d:sync-token/>") {
			t.Errorf("unexpected discovery request: %s %s %q (%v)", r.Method, r.URL, body, err)
		}
		w.WriteHeader(http.StatusMultiStatus)
		fmt.Fprint(w, reportOpen)
		for _, fixture := range []struct{ name, properties string }{
			{"tagged", `<cs:getctag> calendar-tag </cs:getctag><d:sync-token> token-one </d:sync-token>`},
			{"token-only", `<d:sync-token>token-two</d:sync-token>`},
			{"unstamped", ``},
		} {
			fmt.Fprintf(w, `<d:response><d:href>/saved%%20home/%s/</d:href><d:propstat><d:prop xmlns:cs="http://calendarserver.org/ns/"><d:resourcetype><d:collection/><c:calendar/></d:resourcetype><c:supported-calendar-component-set><c:comp name="VTODO"/></c:supported-calendar-component-set>%s</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat><d:propstat><d:prop xmlns:cs="http://calendarserver.org/ns/"><cs:getctag>ignored</cs:getctag><d:sync-token>ignored</d:sync-token></d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat></d:response>`, fixture.name, fixture.properties)
		}
		fmt.Fprint(w, reportClose)
	}))
	defer server.Close()
	got, found, err := CalendarsAt(t.Context(), server.URL+"/initial/", "", "", "/saved%20home/")
	want := []Calendar{
		{Href: "/saved%20home/tagged/", Tag: "calendar-tag", Token: "token-one"},
		{Href: "/saved%20home/token-only/", Tag: "token-two", Token: "token-two"},
		{Href: "/saved%20home/unstamped/"},
	}
	if err != nil || !found || !reflect.DeepEqual(got, want) || calls.Load() != 1 {
		t.Fatalf("cached home listing: %+v, found %t, %v, requests %d", got, found, err, calls.Load())
	}
}

func TestCalendarsAtFallsBackOnlyOnHTTPNotFound(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/gone/":
			w.WriteHeader(http.StatusNotFound)
		case "/refused/":
			w.WriteHeader(http.StatusForbidden)
		case "/redirect/":
			http.Redirect(w, r, "/gone/", http.StatusTemporaryRedirect)
		case "/broken/":
			w.WriteHeader(http.StatusMultiStatus)
			fmt.Fprint(w, `<broken/>`)
		default:
			t.Errorf("unexpected request to %s", r.URL)
		}
	}))
	defer server.Close()
	if got, found, err := CalendarsAt(t.Context(), server.URL, "", "", "/gone/"); got != nil || found || err != nil {
		t.Fatalf("missing home: %+v, found %t, %v", got, found, err)
	}
	for _, home := range []string{"/refused/", "/redirect/", "/broken/", "https://foreign.invalid/cal/"} {
		if _, _, err := CalendarsAt(t.Context(), server.URL, "", "", home); err == nil {
			t.Errorf("accepted unusable home %s", home)
		}
	}
}

func TestSyncCollectionReturnsChangedAndGone(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		user, password, _ := r.BasicAuth()
		body, err := io.ReadAll(r.Body)
		if err != nil || r.Method != "REPORT" || r.URL.Path != "/cal/" || r.Header.Get("Depth") != "0" ||
			user != "fixture" || password != "secret" || !strings.Contains(string(body), `<d:sync-token>http://test.invalid/sync/old?a=1&amp;b=2</d:sync-token><d:sync-level>1</d:sync-level><d:prop><d:getetag/></d:prop>`) {
			t.Errorf("unexpected sync request: %s %s %q (%v)", r.Method, r.URL, body, err)
		}
		w.WriteHeader(http.StatusMultiStatus)
		fmt.Fprintf(w, `%s<d:response><d:href>http://%s/cal/new%%20task.ics</d:href><d:propstat><d:prop><d:getetag>"new"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
<d:response><d:href>/cal/unstamped.ics</d:href><d:propstat><d:prop><d:getetag/></d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat></d:response>%s%s%s`, reportOpen, r.Host, reportGone, reportNext, reportClose)
	}))
	defer server.Close()
	next, changed, removed, ok, err := SyncCollection(t.Context(), server.URL, "fixture", "secret", "/cal/", "http://test.invalid/sync/old?a=1&b=2")
	if err != nil || !ok || next != "http://test.invalid/sync/next" ||
		!reflect.DeepEqual(changed, []ObjectRef{{Href: "/cal/new%20task.ics", ETag: `"new"`}, {Href: "/cal/unstamped.ics"}}) ||
		!reflect.DeepEqual(removed, []string{"/cal/gone.ics"}) {
		t.Fatalf("sync delta: next=%q changed=%+v removed=%v ok=%t err=%v", next, changed, removed, ok, err)
	}
}

func TestSyncCollectionDiscardsIncompleteReports(t *testing.T) {
	for _, fixture := range []struct {
		name, body string
		status     int
	}{
		{"unsupported", "", http.StatusMethodNotAllowed},
		{"forgotten token", `<d:error xmlns:d="DAV:"><d:valid-sync-token/></d:error>`, http.StatusForbidden},
		{"missing token", reportOpen + reportGone + reportClose, http.StatusMultiStatus},
		{"truncated XML", reportOpen + reportGone + reportNext, http.StatusMultiStatus},
		{"foreign root", `<other xmlns:d="DAV:">` + reportGone + reportNext + `</other>`, http.StatusMultiStatus},
		{"second root", reportOpen + reportGone + reportNext + reportClose + `<extra/>`, http.StatusMultiStatus},
		{"ambiguous token", reportOpen + reportGone + reportNext + reportNext + reportClose, http.StatusMultiStatus},
		{"server limit", reportOpen + reportGone + `<d:response><d:href>/cal/</d:href><d:status>HTTP/1.1 507 Insufficient Storage</d:status></d:response>` + reportNext + reportClose, http.StatusMultiStatus},
		{"misplaced error", reportOpen + reportGone + `<d:error><d:number-of-matches-within-limits/></d:error>` + reportNext + reportClose, http.StatusMultiStatus},
		{"ambiguous deletion", reportOpen + reportGone + reportGone + reportNext + reportClose, http.StatusMultiStatus},
		{"missing propstat", reportOpen + reportGone + `<d:response><d:href>/cal/unreadable.ics</d:href></d:response>` + reportNext + reportClose, http.StatusMultiStatus},
		{"bad propstat", reportOpen + reportGone + `<d:response><d:href>/cal/unreadable.ics</d:href><d:propstat><d:prop><d:getetag>"hidden"</d:getetag></d:prop><d:status>HTTP/1.1 403 Forbidden</d:status></d:propstat></d:response>` + reportNext + reportClose, http.StatusMultiStatus},
	} {
		t.Run(fixture.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(fixture.status)
				fmt.Fprint(w, fixture.body)
			}))
			defer server.Close()
			token, changed, removed, ok, _ := SyncCollection(t.Context(), server.URL, "", "", "/cal/", "old")
			if ok || token != "" || len(changed) != 0 || len(removed) != 0 {
				t.Fatalf("incomplete report returned a delta: %q %+v %v %t", token, changed, removed, ok)
			}
		})
	}
}

func TestSyncCollectionRejectsOutOfScopeAddresses(t *testing.T) {
	for _, href := range []string{
		"https://foreign.invalid/cal/object.ics", "/cal/object.ics?signature=secret",
		"/cal/object.ics#", "/cal-other/object.ics", "/cal/sub/object.ics",
		"/cal/../cal/object.ics", "/cal/%2e%2e/cal/object.ics", "/cal/sub%2Fobject.ics", "/cal/x%5Cobject.ics",
	} {
		t.Run(href, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(http.StatusMultiStatus)
				fmt.Fprintf(w, `%s%s<d:response><d:href>%s</d:href><d:status>HTTP/1.1 404 Not Found</d:status></d:response>%s%s`, reportOpen, reportGone, href, reportNext, reportClose)
			}))
			defer server.Close()
			token, changed, removed, ok, _ := SyncCollection(t.Context(), server.URL, "", "", "/cal/", "old")
			if ok || token != "" || len(changed) != 0 || len(removed) != 0 {
				t.Fatalf("unsafe href returned a delta: %q %+v %v %t", token, changed, removed, ok)
			}
		})
	}
}

func TestMultigetReturnsOnlyReadableRequestedObjects(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(r.Body)
		if err != nil || r.Method != "REPORT" || r.URL.EscapedPath() != "/cal/" || r.Header.Get("Depth") != "" ||
			!strings.Contains(string(body), `<d:getetag/><c:calendar-data/>`) ||
			!strings.Contains(string(body), `<d:href>/cal/read%20&amp;%20keep.ics</d:href>`) ||
			!strings.Contains(string(body), `<d:href>/cal/omitted.ics</d:href>`) ||
			strings.Contains(string(body), "signature") || strings.Contains(string(body), "foreign.invalid") {
			t.Errorf("unexpected multiget request: %s %s %q (%v)", r.Method, r.URL, body, err)
		}
		w.WriteHeader(http.StatusMultiStatus)
		fmt.Fprintf(w, `%s<d:response><d:href>http://%s/cal/read%%20&amp;%%20keep.ics</d:href><d:propstat><d:prop><d:getetag>"actual"</d:getetag><c:calendar-data>BEGIN:VCALENDAR&#xD;&#xA;END:VCALENDAR&#xD;&#xA;</c:calendar-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
<d:response><d:href>/cal/not-readable.ics</d:href><d:propstat><d:prop><c:calendar-data>refused</c:calendar-data></d:prop><d:status>HTTP/1.1 403 Forbidden</d:status></d:propstat></d:response>
<d:response><d:href>/cal/broken-data.ics</d:href><d:propstat><d:prop><c:calendar-data><c:invalid/></c:calendar-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
<d:response><d:href>/cal/extra.ics</d:href><d:propstat><d:prop><c:calendar-data>unrequested</c:calendar-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>%s%s`, reportOpen, r.Host, reportGone, reportClose)
	}))
	defer server.Close()
	readable := server.URL + "/cal/read%20&%20keep.ics"
	got, err := Multiget(t.Context(), server.URL, "", "", "/cal/", []ObjectRef{
		{Href: readable, ETag: `"listed"`},
		{Href: "/cal/omitted.ics"},
		{Href: "/cal/not-readable.ics"},
		{Href: "/cal/broken-data.ics"},
		{Href: "/cal/gone.ics"},
		{Href: "/cal/signed.ics?signature=secret"},
		{Href: "https://foreign.invalid/cal/item.ics"},
	})
	want := map[string]ObjectData{readable: {Body: "BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n", ETag: `"actual"`}}
	if err != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("multiget: %+v (%v)", got, err)
	}
}

func TestReportsBoundResponseAndPreserveCancellation(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusMultiStatus)
		fmt.Fprint(w, reportOpen, reportGone, reportNext)
		block := strings.Repeat(" ", 1<<20)
		for range 33 {
			if _, err := io.WriteString(w, block); err != nil {
				return
			}
		}
		fmt.Fprint(w, reportClose)
	}))
	defer server.Close()
	token, changed, removed, ok, err := SyncCollection(t.Context(), server.URL, "", "", "/cal/", "old")
	if ok || token != "" || len(changed) != 0 || len(removed) != 0 || !errors.Is(err, errResponseTooLarge) {
		t.Fatalf("oversized report: %q %+v %v %t (%v)", token, changed, removed, ok, err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := Multiget(ctx, server.URL, "", "", "/cal/", []ObjectRef{{Href: "/cal/item.ics"}}); !errors.Is(err, context.Canceled) {
		t.Fatalf("multiget did not propagate cancellation: %v", err)
	}
}
