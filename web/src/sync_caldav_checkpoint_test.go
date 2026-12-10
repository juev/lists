package main

import (
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

func TestCalDAVCheckpointCommitsWithRemoteDeletion(t *testing.T) {
	dir, binary, rust := calDAVCollectionsFixture(t)
	address := startRustWebDAV(t, binary, dir).String() + "/calendar/"
	session, _, list, id := seedCalDAVCollection(t, address, rust)
	const checkpoint = `SELECT coalesce(tag,'') || ' ' || coalesce(token,'') FROM caldav_calendars WHERE list_id=?`
	before := syncMergeText(t, session.db, checkpoint, list)
	tag, token, _ := strings.Cut(before, " ")
	if tag == "" || token == "" {
		t.Fatalf("the fixture did not publish an initial checkpoint: %q", before)
	}
	if err := os.Remove(filepath.Join(dir, "calendar", list, calDAVObjectName(id))); err != nil {
		t.Fatal(err)
	}
	importSQL(t, session.db, `CREATE TRIGGER reject_cal_dav_checkpoint BEFORE UPDATE OF token ON caldav_calendars
		BEGIN SELECT RAISE(ABORT, 'CalDAV checkpoint refused'); END`)
	if _, err := session.run(); err == nil || !strings.Contains(err.Error(), "CalDAV checkpoint refused") {
		t.Fatalf("expected the checkpoint write to fail: %v", err)
	}
	if got := syncMergeText(t, session.db, checkpoint, list); got != before {
		t.Fatalf("failed transaction advanced the checkpoint: %q, want %q", got, before)
	}
	if got := syncMergeText(t, session.db, `SELECT deleted FROM tasks WHERE id=?`, id); got != "0" {
		t.Fatal("failed transaction moved the task to Trash")
	}
	if got := syncMergeText(t, session.db, `SELECT count(*) FROM caldav_items WHERE uid=?`, id); got != "1" {
		t.Fatal("failed transaction removed the cached VTODO")
	}
	importSQL(t, session.db, `DROP TRIGGER reject_cal_dav_checkpoint`)
	requests := filepath.Join(dir, ".requests")
	writeCalDAVFixtureFile(t, requests, "")
	if report, err := session.run(); err != nil || report != (registerSyncReport{Pulled: 1}) {
		t.Fatalf("retry did not reconcile the deletion: %+v, %v", report, err)
	}
	if got := syncMergeText(t, session.db, checkpoint, list); got == before {
		t.Fatal("successful retry did not record the new checkpoint")
	}
	if got := syncMergeText(t, session.db, `SELECT deleted FROM tasks WHERE id=?`, id); got != "1" {
		t.Fatal("successful retry did not move the deleted task to Trash")
	}
	log := string(folderTestRead(t, requests))
	if !strings.Contains(log, "REPORT /calendar/"+list+"/ sync-collection\n") || strings.Contains(log, "PROPFIND /calendar/"+list+"/") {
		t.Fatalf("retry did not resume from the previous token:\n%s", log)
	}
	t.Log("a failed SQLite checkpoint rolled back Trash and cache changes; retry used the previous sync token")
}

func TestCalDAVFetchedVersionDoesNotAdvanceUnrelatedCheckpoint(t *testing.T) {
	dir, binary, rust := calDAVCollectionsFixture(t)
	upstream := startRustWebDAV(t, binary, dir)
	var changed atomic.Bool
	proxy := &httputil.ReverseProxy{Rewrite: func(req *httputil.ProxyRequest) { req.SetURL(upstream) }}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/event.ics") && changed.CompareAndSwap(true, false) {
			path := filepath.Join(dir, strings.TrimPrefix(r.URL.Path, "/"))
			body, err := os.ReadFile(path)
			if err == nil {
				err = os.WriteFile(path, []byte(strings.Replace(string(body), "Listed event", "Fetched event", 1)), 0600)
			}
			if err != nil {
				http.Error(w, err.Error(), http.StatusInternalServerError)
				return
			}
		}
		proxy.ServeHTTP(w, r)
	}))
	defer server.Close()
	session, _, list, _ := seedCalDAVCollection(t, server.URL+"/calendar/", rust)
	event := filepath.Join(dir, "calendar", list, "event.ics")
	const body = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:foreign-event\r\nSUMMARY:Listed event\r\nDTSTART:20990101T120000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
	writeCalDAVFixtureFile(t, event, body)
	changed.Store(true)
	if report, err := session.run(); err != nil || report != (registerSyncReport{}) || changed.Load() {
		t.Fatalf("read a foreign event changed during GET: %+v, %v", report, err)
	}
	const checkpoint = `SELECT coalesce(tag,'') || coalesce(token,'') FROM caldav_calendars WHERE list_id=?`
	if got := syncMergeText(t, session.db, checkpoint, list); got != "" {
		t.Fatalf("the checkpoint describes a different object version: %q", got)
	}
	// If the event returns to the listed version, the previous tag can
	// reappear too. Reading again must correct the cached ETag.
	writeCalDAVFixtureFile(t, event, body)
	if report, err := session.run(); err != nil || report != (registerSyncReport{}) {
		t.Fatalf("refresh the calendar after the race: %+v, %v", report, err)
	}
	if got := syncMergeText(t, session.db, checkpoint, list); got == "" {
		t.Fatal("the full read did not record a checkpoint")
	}
}

func TestCalDAVFullListingDoesNotKeepAnOlderStamp(t *testing.T) {
	dir, binary, rust := calDAVCollectionsFixture(t)
	writeCalDAVFixtureFile(t, filepath.Join(dir, ".no-sync"), "")
	upstream := startRustWebDAV(t, binary, dir)
	var event atomic.Pointer[string]
	proxy := &httputil.ReverseProxy{Rewrite: func(req *httputil.ProxyRequest) { req.SetURL(upstream) }}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if path := event.Load(); path != nil && r.Method == "PROPFIND" && r.Header.Get("Depth") == "1" &&
			r.URL.Path == "/calendar/"+filepath.Base(filepath.Dir(*path))+"/" && event.CompareAndSwap(path, nil) {
			const body = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:new-event\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
			if err := os.WriteFile(*path, []byte(body), 0600); err != nil {
				http.Error(w, err.Error(), http.StatusInternalServerError)
				return
			}
		}
		proxy.ServeHTTP(w, r)
	}))
	defer server.Close()
	session, _, list, _ := seedCalDAVCollection(t, server.URL+"/calendar/", rust)
	if _, err := session.db.ExecContext(t.Context(), `UPDATE caldav_calendars SET tag=NULL WHERE list_id=?`, list); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "calendar", list, "event.ics")
	event.Store(&path)
	if report, err := session.run(); err != nil || report != (registerSyncReport{}) || event.Load() != nil {
		t.Fatalf("read a calendar changed between discovery and listing: %+v, %v", report, err)
	}
	if got := syncMergeText(t, session.db, `SELECT coalesce(tag,'') FROM caldav_calendars WHERE list_id=?`, list); got != "" {
		t.Fatalf("stored a tag from before the event was listed: %q", got)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if report, err := session.run(); err != nil || report != (registerSyncReport{}) {
		t.Fatalf("refresh after the event was removed: %+v, %v", report, err)
	}
	if got := syncMergeText(t, session.db, `SELECT count(*) FROM caldav_items WHERE href=?`, "/calendar/"+list+"/event.ics"); got != "0" {
		t.Fatal("the old tag hid the event's removal")
	}
}

func TestCalDAVCheckpointRejectsCacheDeduplicatedByRust(t *testing.T) {
	dir, binary, rust := calDAVCollectionsFixture(t)
	address := startRustWebDAV(t, binary, dir).String() + "/calendar/"
	session, _, list, id := seedCalDAVCollection(t, address, rust)
	name := calDAVObjectName(id)
	original := filepath.Join(dir, "calendar", list, name)
	copyPath := filepath.Join(dir, "calendar", "lists-inbox", name)
	writeCalDAVFixtureFile(t, copyPath, string(folderTestRead(t, original)))
	for range 2 {
		if report, err := session.run(); err != nil {
			t.Fatalf("read both copies: %+v, %v", report, err)
		}
	}
	if got := syncMergeText(t, session.db, `SELECT count(*) FROM caldav_items WHERE uid=?`, id); got != "2" {
		t.Fatalf("fixture did not establish two cached copies: %s", got)
	}
	// Rust keeps one cached href per UID even while both resources exist.
	if _, err := session.db.ExecContext(t.Context(), `DELETE FROM caldav_items WHERE calendar=? AND uid=?`, "/calendar/"+list+"/", id); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(copyPath); err != nil {
		t.Fatal(err)
	}
	if report, err := session.run(); err != nil {
		t.Fatalf("reconcile the cache handed back by Rust: %+v, %v", report, err)
	}
	if got := syncMergeText(t, session.db, `SELECT deleted FROM tasks WHERE id=?`, id); got != "0" {
		t.Fatal("Go trashed the task although one copy still existed on the server")
	}
	if got := syncMergeText(t, session.db, `SELECT count(*) FROM caldav_items WHERE uid=?`, id); got != "1" {
		t.Fatalf("expected one remaining server copy, got %s", got)
	}
}
