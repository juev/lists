package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"encoding/xml"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/juev/lists/web/internal/caldav"
	"github.com/juev/lists/web/internal/ntfy"
)

const nudgeInbox = "/calendar/lists-inbox/"

func TestCalDAVNudgesRetryWithTheLatestPeerTable(t *testing.T) {
	var lock sync.Mutex
	const sharedTopic = "https://ntfy.example/00000000000000000000000000000000"
	peers := map[string]string{"first": "https://peer.example/first", "late": sharedTopic}
	var patches int
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lock.Lock()
		defer lock.Unlock()
		if r.URL.Path != nudgeInbox {
			t.Errorf("push property request went to %s", r.URL.Path)
		}
		switch r.Method {
		case "PROPFIND":
			body, _ := io.ReadAll(r.Body)
			if r.Header.Get("Depth") != "0" || !strings.Contains(string(body), `<l:push xmlns:l="https://evsyukov.org/ns/lists"/>`) {
				t.Error("did not request the Lists push property on the Inbox")
			}
			writeNudgeDAVStatus(w, fmt.Sprintf(`<d:propstat><d:prop><l:push>%s</l:push><d:getetag>"%d"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>`,
				nudgeDAVValue(t, peers), patches))
		case "PROPPATCH":
			if want := fmt.Sprintf(`"%d"`, patches); r.Header.Get("If-Match") != want {
				t.Errorf("If-Match = %q, want %s", r.Header.Get("If-Match"), want)
			}
			var body struct {
				Prop struct {
					Push string `xml:"https://evsyukov.org/ns/lists push"`
				} `xml:"DAV: set>prop"`
			}
			if err := xml.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Errorf("cannot decode PROPPATCH: %v", err)
			}
			table, valid := decodeCalDAVNudgeTable(body.Prop.Push)
			for device, address := range peers {
				if !valid || table[device] != address {
					t.Errorf("PROPPATCH did not preserve %s: %v", device, table)
				}
			}
			patches++
			if patches == 1 {
				peers["raced"] = "https://peer.example/raced"
				writeNudgeDAVStatus(w, `<d:propstat><d:prop><l:push/></d:prop><d:status>HTTP/1.1 412 Precondition Failed</d:status></d:propstat>`)
				return
			}
			peers = table
			writeNudgeDAVStatus(w, `<d:propstat><d:prop><l:push/></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>`)
		default:
			t.Errorf("unexpected request %s", r.Method)
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	defer server.Close()
	s := newCalDAVNudgeTestExchange(t, server.URL+"/calendar/", "https://ntfy.example")
	found := []caldav.Calendar{{Href: nudgeInbox, Push: nudgeDAVValue(t, map[string]string{"first": peers["first"]})}}
	got := s.reconcileCalDAVNudges(nudgeInbox, found)
	lock.Lock()
	defer lock.Unlock()
	endpoint, _ := s.nudges.subscription()
	if patches != 2 || endpoint != sharedTopic || peers[s.nudges.device] != endpoint || len(peers) != 4 || len(got) != 3 || got["raced"] != peers["raced"] {
		t.Fatalf("did not register without losing peers: patches=%d, stored=%v, observed=%v", patches, peers, got)
	}
}

func TestCalDAVNudgesDoesNotRepeatRejectedPropertyUpdate(t *testing.T) {
	var patches, probes atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case "PROPFIND":
			probes.Add(1)
			writeNudgeDAVStatus(w, `<d:propstat><d:prop><l:push/></d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat>`)
		case "PROPPATCH":
			patches.Add(1)
			writeNudgeDAVStatus(w, `<d:propstat><d:prop><d:displayname/></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>`+
				`<d:propstat><d:prop><l:push/></d:prop><d:status>HTTP/1.1 403 Forbidden</d:status></d:propstat>`)
		default:
			t.Errorf("unexpected request %s", r.Method)
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	defer server.Close()
	s := newCalDAVNudgeTestExchange(t, server.URL+"/calendar/", "https://ntfy.example")
	for range 2 {
		if got := s.reconcileCalDAVNudges(nudgeInbox, nil); len(got) != 0 {
			t.Fatalf("a missing property had peers: %v", got)
		}
	}
	if patches.Load() != 1 || probes.Load() != 1 {
		t.Fatalf("refusal was not recognized: %d PROPPATCH, %d PROPFIND", patches.Load(), probes.Load())
	}
}

func TestCalDAVNudgesDoesNotOverwriteAnInvalidTable(t *testing.T) {
	raw := base64.StdEncoding.EncodeToString([]byte(`{"peer":null}`))
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Errorf("malformed table caused an extra %s", r.Method)
		w.WriteHeader(http.StatusBadRequest)
	}))
	defer server.Close()
	s := newCalDAVNudgeTestExchange(t, server.URL+"/calendar/", "https://ntfy.example")
	got := s.reconcileCalDAVNudges(nudgeInbox, []caldav.Calendar{{Href: nudgeInbox, Push: raw}})
	if len(got) != 0 {
		t.Fatalf("malformed registration exposed peers: %v", got)
	}
}

func TestCalDAVNudgesWithRust(t *testing.T) {
	dir, dav, rust := calDAVCollectionsFixture(t)
	address := startRustWebDAV(t, dav, dir).String() + "/calendar/"
	rustDir := t.TempDir()
	rust(rustDir, "caldav", address, "user")
	rust(rustDir, "sync")
	rustDevice := syncMergeText(t, importOpen(t, rustDir), `SELECT value FROM meta WHERE key='device'`)
	s := newCalDAVNudgeTestExchange(t, address, "https://ntfy.example")
	p := s.nudges
	s.nudges = nil
	if _, err := s.run(); err != nil {
		t.Fatal(err)
	}
	s.nudges = p
	startCalDAVNudgeTestActor(t, p)
	// The Rust example CLI cannot set an endpoint. Seed its registration using
	// the Rust wire format so a later Rust pass can retire it.
	const rustEndpoint = "https://peer.example/rust"
	const otherEndpoint = "https://peer.example/other"
	peers := map[string]string{rustDevice: rustEndpoint, "other": otherEndpoint}
	if err := caldav.SetCalendarPush(t.Context(), address, "user", "secret", nudgeInbox, "", nudgeDAVValue(t, peers)); err != nil {
		t.Fatal(err)
	}
	assertTable := func(want map[string]string) {
		t.Helper()
		raw, _, err := caldav.ReadCalendarPush(t.Context(), address, "user", "secret", nudgeInbox)
		got, valid := decodeCalDAVNudgeTable(raw)
		if err != nil || !valid || !maps.Equal(got, want) {
			t.Fatalf("Inbox push table = %v (%v), want %v", got, err, want)
		}
	}
	assertPass := func(writes int, destinations ...string) {
		t.Helper()
		report, err := s.run()
		if err != nil || report.Pushed != writes {
			t.Fatalf("sync returned %+v, %v; want %d writes", report, err, writes)
		}
		finishCalDAVNudgeTestPass(t, s.nudges)
		var got []string
		select {
		case got = <-s.nudges.outgoing:
		default:
		}
		slices.Sort(got)
		if !slices.Equal(got, destinations) {
			t.Fatalf("queued nudges = %v, want %v", got, destinations)
		}
	}
	// Hold registration until the field pass has finished and its request
	// context is cancelled. Only the worker should publish the push address.
	started, release := make(chan struct{}), make(chan struct{})
	p.enqueue(false, func(ctx context.Context, _ bool) {
		close(started)
		select {
		case <-release:
		case <-ctx.Done():
		}
	})
	awaitSignal(t, started, "CalDAV nudge worker did not reach the barrier")
	pass := s
	fieldCtx, cancelField := context.WithCancel(s.ctx)
	pass.ctx = fieldCtx
	report, err := pass.run()
	cancelField()
	if err != nil || report.Pushed != 0 {
		t.Fatalf("field pass while registration was blocked: %+v, %v", report, err)
	}
	assertTable(peers)
	close(release)
	finishCalDAVNudgeTestPass(t, p)
	peers[p.device], _ = p.subscription()
	assertTable(peers)
	if len(p.outgoing) != 0 {
		t.Fatal("address registration queued a nudge")
	}
	requests := filepath.Join(dir, ".requests")
	writeCalDAVFixtureFile(t, requests, "")
	assertPass(0)
	assertCalDAVReadOnly(t, requests)

	addCalDAVReportTask(t, s, "inbox", "Go nudge")
	assertPass(1, otherEndpoint, rustEndpoint)
	rust(rustDir, "sync")
	delete(peers, rustDevice)
	assertTable(peers) // Rust read Go's table and retired only its own row.

	s.nudges = openCalDAVNudgeTestClient(t, s, "")
	startCalDAVNudgeTestActor(t, s.nudges)
	assertPass(0)
	delete(peers, p.device)
	assertTable(peers)
	addCalDAVReportTask(t, s, "inbox", "Go still sends with receiving off")
	assertPass(1, otherEndpoint)
}

func TestCalDAVNudgesWithRustServerDroppingCustomProperties(t *testing.T) {
	dir, dav, _ := calDAVCollectionsFixture(t)
	writeCalDAVFixtureFile(t, filepath.Join(dir, ".no-custom-props"), "")
	address := startRustWebDAV(t, dav, dir).String() + "/calendar/"
	s := newCalDAVNudgeTestExchange(t, address, "https://ntfy.example")
	startCalDAVNudgeTestActor(t, s.nudges)
	if _, err := s.run(); err != nil {
		t.Fatal(err)
	}
	finishCalDAVNudgeTestPass(t, s.nudges)
	requests := filepath.Join(dir, ".requests")
	writeCalDAVFixtureFile(t, requests, "")
	addCalDAVReportTask(t, s, "inbox", "Sync works without the push property")
	if report, err := s.run(); err != nil || report.Pushed != 1 {
		t.Fatalf("sync did not upload without push: %+v, %v", report, err)
	}
	finishCalDAVNudgeTestPass(t, s.nudges)
	if len(s.nudges.outgoing) != 0 {
		t.Fatal("missing property produced a nudge")
	}
	if strings.Contains(string(folderTestRead(t, requests)), "PROPPATCH ") {
		t.Fatal("sync retried a property the server dropped")
	}
}

func newCalDAVNudgeTestExchange(t *testing.T, address, server string) calDAVExchange {
	t.Helper()
	dir := t.TempDir()
	s := calDAVExchange{ctx: t.Context(), db: openMergeTestStore(t, dir), root: openFolderTestRoot(t, dir),
		address: address, user: "user", password: "secret", now: time.Now()}
	importSQL(t, s.db, `INSERT INTO meta(key,value) VALUES ('sync',json_object('kind','caldav','url',?,'user','user'))`, address)
	s.nudges = openCalDAVNudgeTestClient(t, s, server)
	return s
}

func openCalDAVNudgeTestClient(t *testing.T, s calDAVExchange, server string) *syncNudges {
	t.Helper()
	client, err := ntfy.New(server, "")
	if err != nil {
		t.Fatal(err)
	}
	nudges, err := openSyncNudges(t.Context(), t.Context(), s.db, client)
	if err != nil {
		t.Fatal(err)
	}
	return nudges
}

func startCalDAVNudgeTestActor(t *testing.T, nudges *syncNudges) {
	t.Helper()
	done := make(chan struct{})
	go func() {
		defer close(done)
		nudges.register()
	}()
	t.Cleanup(func() { awaitSignal(t, done, "CalDAV nudge worker did not stop after test context cancellation") })
}

func finishCalDAVNudgeTestPass(t *testing.T, nudges *syncNudges) {
	t.Helper()
	// The sentinel must wait for the worker to take the pending refresh;
	// enqueuing it sooner would replace that refresh.
	waitForStandaloneSync(t, "CalDAV nudge worker to take the refresh", func() bool {
		nudges.mu.Lock()
		defer nudges.mu.Unlock()
		return nudges.refresh == nil
	})
	done := make(chan struct{})
	nudges.enqueue(false, func(context.Context, bool) { close(done) })
	awaitSignal(t, done, "CalDAV nudge refresh did not finish")
}

func nudgeDAVValue(t *testing.T, peers map[string]string) string {
	t.Helper()
	data, err := json.Marshal(peers)
	if err != nil {
		t.Error(err)
	}
	return base64.StdEncoding.EncodeToString(data)
}

func writeNudgeDAVStatus(w http.ResponseWriter, properties string) {
	w.WriteHeader(http.StatusMultiStatus)
	fmt.Fprintf(w, `<d:multistatus xmlns:d="DAV:" xmlns:l="https://evsyukov.org/ns/lists"><d:response><d:href>%s</d:href>%s</d:response></d:multistatus>`,
		nudgeInbox, properties)
}
