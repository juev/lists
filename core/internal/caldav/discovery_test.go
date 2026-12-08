package caldav

import (
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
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
		t.Skip("run caldav-oracle.py with --go-discovery")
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
}
