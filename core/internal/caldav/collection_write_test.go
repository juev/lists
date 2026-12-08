package caldav

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestDeleteEmptyCalendarDoesNotRetryAStaleListing(t *testing.T) {
	var deletes atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case "PROPFIND":
			if r.Header.Get("Depth") != "1" {
				t.Error("expected a full collection listing")
			}
			w.WriteHeader(http.StatusMultiStatus)
			io.WriteString(w, `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>/fixture/tasks/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/><c:calendar/></d:resourcetype><d:getetag>"empty"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`)
		case http.MethodDelete:
			deletes.Add(1)
			if r.Header.Get("If-Match") != `"empty"` {
				t.Error("collection delete did not match the listing version")
			}
			w.WriteHeader(http.StatusPreconditionFailed)
		default:
			t.Errorf("unexpected request: %s", r.Method)
		}
	}))
	defer server.Close()
	if removed, err := DeleteEmptyCalendar(t.Context(), server.URL, "", "", "/fixture/tasks/"); err != nil || removed || deletes.Load() != 1 {
		t.Fatalf("a stale listing did not stop removal: %v (%v), deletes=%d", removed, err, deletes.Load())
	}
}

func TestCollectionMissingRequiresExplicitNotFound(t *testing.T) {
	for _, status := range []int{http.StatusNotFound, http.StatusForbidden, http.StatusMultiStatus} {
		s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(status) }))
		missing, err := CollectionMissing(t.Context(), s.URL, "", "", "/fixture/tasks/")
		s.Close()
		if missing != (status == http.StatusNotFound) || (err != nil) != (status == http.StatusForbidden) {
			t.Fatalf("HTTP %d classified as missing=%v (%v)", status, missing, err)
		}
	}
}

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
