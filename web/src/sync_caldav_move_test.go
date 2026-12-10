package main

import (
	"errors"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/juev/lists/web/internal/caldav"
)

func TestCalDAVCreateCalendarAndMoveWithRust(t *testing.T) {
	cli, dav := os.Getenv("LISTS_RUST_READER"), os.Getenv("LISTS_RUST_WEBDAV")
	if cli == "" || dav == "" {
		t.Skip("set LISTS_RUST_READER and LISTS_RUST_WEBDAV to the compiled Rust examples")
	}
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, "calendar"), 0700); err != nil {
		t.Fatal(err)
	}
	upstream := startRustWebDAV(t, dav, dir)
	var loseCalendarReply, losePutReply, loseDeleteReply atomic.Bool
	var created atomic.Int32
	proxy := &httputil.ReverseProxy{
		Rewrite: func(req *httputil.ProxyRequest) { req.SetURL(upstream) },
		ModifyResponse: func(response *http.Response) error {
			request := response.Request
			if response.StatusCode/100 != 2 {
				return nil
			}
			if strings.Contains(request.URL.Path, "/lists-inbox/") {
				if request.Method == http.MethodDelete && loseDeleteReply.CompareAndSwap(true, false) {
					return errors.New("source deletion response interrupted")
				}
				return nil
			}
			switch request.Method {
			case "MKCALENDAR":
				created.Add(1)
				if loseCalendarReply.CompareAndSwap(true, false) {
					return errors.New("calendar creation response interrupted")
				}
			case http.MethodPut:
				if losePutReply.CompareAndSwap(true, false) {
					return errors.New("move publication response interrupted")
				}
			}
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) {
			http.Error(w, "response interrupted", http.StatusBadGateway)
		},
	}
	server := httptest.NewServer(proxy)
	defer server.Close()
	address := server.URL + "/calendar/"
	goDir, rustDir := t.TempDir(), t.TempDir()
	rust := rustWebDAVCLI(t, cli)
	const title = "Переносимая задача"
	id := strings.TrimSpace(rust(goDir, "add", title))
	rust(goDir, "note", id, "Original note")
	input := filepath.Join(t.TempDir(), "inline.txt")
	const inline = "inline content survives a calendar move\n"
	if err := os.WriteFile(input, []byte(inline), 0600); err != nil {
		t.Fatal(err)
	}
	attachment := strings.TrimSpace(rust(goDir, "attach", id, input))
	rust(goDir, "caldav", address, "user")

	db := importOpen(t, goDir)
	session := calDAVExchange{ctx: t.Context(), db: db, root: openFolderTestRoot(t, goDir), address: address, user: "user", password: "secret", now: time.Now()}
	if report, err := session.run(); err != nil || report != (registerSyncReport{Pushed: 2}) {
		t.Fatalf("bootstrap Inbox and VTODO in Go: %+v, %v", report, err)
	}
	rust(rustDir, "caldav", address, "user")
	rust(rustDir, "sync")
	if got := rust(rustDir, "list"); got != "inbox\t\t"+title+"\n" {
		t.Fatalf("Rust did not see the original VTODO: %q", got)
	}
	oldHref := syncMergeText(t, db, `SELECT href FROM caldav_items WHERE uid=?`, id)
	source := filepath.Join(dir, strings.TrimPrefix(oldHref, "/"))
	withForeign := strings.Replace(string(folderTestRead(t, source)), "END:VTODO\r\n", "X-OTHER:Keep this value\r\nEND:VTODO\r\n", 1)
	if err := os.WriteFile(source, []byte(withForeign), 0600); err != nil {
		t.Fatal(err)
	}
	const listName = "Go & <Архив>"
	list, err := createList(t.Context(), db, listName, session.now)
	if err != nil {
		t.Fatal(err)
	}
	listID := list["id"].(string)
	if _, err := moveTask(t.Context(), db, id, listID, false, session.now); err != nil {
		t.Fatal(err)
	}

	loseCalendarReply.Store(true)
	if _, err := session.run(); err == nil || !strings.Contains(err.Error(), "HTTP 502") {
		t.Fatalf("expected a lost MKCALENDAR reply: %v", err)
	}
	createdDir := filepath.Join(dir, "calendar", listID)
	if info, err := os.Stat(createdDir); err != nil || !info.IsDir() {
		t.Fatalf("server did not create the destination calendar: %v", err)
	}
	if _, err := os.Stat(source); err != nil {
		t.Fatalf("calendar creation failure removed the only task copy: %v", err)
	}

	losePutReply.Store(true)
	if _, err := session.run(); err == nil || !strings.Contains(err.Error(), "HTTP 502") {
		t.Fatalf("expected a lost destination PUT reply: %v", err)
	}
	target := filepath.Join(createdDir, calDAVObjectName(id))
	if _, err := os.Stat(target); err != nil {
		t.Fatalf("the destination PUT did not reach the server: %v", err)
	}
	if _, err := os.Stat(source); err != nil {
		t.Fatalf("a lost destination PUT reply removed the original: %v", err)
	}
	if got := syncMergeText(t, db, `SELECT count(*) FROM meta WHERE key GLOB ?`, calDAVMovePrefix+"*:"+id); got != "1" {
		t.Fatalf("lost PUT reply lost the move intent: %s", got)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	db = importOpen(t, goDir)
	session.db = db

	const lateNote = "Late source edit"
	const lateProperty = "X-LATE:Only on the source"
	updated := strings.Replace(string(folderTestRead(t, source)), "DESCRIPTION:Original note\r\n", "DESCRIPTION:"+lateNote+"\r\n", 1)
	updated = strings.Replace(updated, "END:VTODO\r\n", lateProperty+"\r\nEND:VTODO\r\n", 1)
	if err := os.WriteFile(source, []byte(updated), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := session.run(); err == nil || !strings.Contains(err.Error(), "kept the source") {
		t.Fatalf("expected a conflict between foreign properties: %v", err)
	}
	if body := string(folderTestRead(t, source)); !strings.Contains(body, lateProperty) {
		t.Fatal("move lost the only copy of a late foreign property")
	}
	updated = strings.Replace(string(folderTestRead(t, target)), "END:VTODO\r\n", lateProperty+"\r\nEND:VTODO\r\n", 1)
	if err := os.WriteFile(target, []byte(updated), 0600); err != nil {
		t.Fatal(err)
	}
	loseDeleteReply.Store(true)
	if _, err := session.run(); err == nil || !strings.Contains(err.Error(), "HTTP 502") || created.Load() != 1 {
		t.Fatalf("expected a lost source DELETE reply after reusing the destination: %v; created=%d", err, created.Load())
	}
	objects, err := filepath.Glob(filepath.Join(dir, "calendar", "*", "*.ics"))
	if err != nil || len(objects) != 1 || objects[0] != target {
		t.Fatalf("expected only the moved VTODO: %v, %v", objects, err)
	}
	if body := string(folderTestRead(t, target)); !strings.Contains(body, "X-OTHER:Keep this value") ||
		!strings.Contains(body, "DESCRIPTION:"+lateNote) || !strings.Contains(body, lateProperty) {
		t.Fatal("move lost the source properties or the late edit")
	}
	if _, err := os.Stat(source); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("the source object was not removed: %v", err)
	}
	if report, err := session.run(); err != nil || report != (registerSyncReport{}) {
		t.Fatalf("retry of an unconfirmed source DELETE: %+v, %v", report, err)
	}
	if got := syncMergeText(t, db, `SELECT count(*) FROM meta WHERE key GLOB ?`, calDAVMovePrefix+"*:"+id); got != "0" {
		t.Fatalf("completed move left an intent: %s", got)
	}
	rust(rustDir, "sync")
	if got := rust(rustDir, "list"); got != listID+"\t\t"+title+"\n" {
		t.Fatalf("Rust did not see exactly one task in the new list: %q", got)
	}
	rustDB := importOpen(t, rustDir)
	if got := syncMergeText(t, rustDB, `SELECT name FROM lists WHERE id=?`, listID); got != listName {
		t.Fatalf("Rust read a different calendar name: %q", got)
	}
	digest := syncMergeText(t, rustDB, `SELECT sha256 FROM attachments WHERE id=?`, attachment)
	if got := string(folderTestRead(t, filepath.Join(rustDir, "blobs", digest))); got != inline {
		t.Fatalf("Rust lost the inline attachment: %q", got)
	}
	if err := rustDB.Close(); err != nil {
		t.Fatal(err)
	}
	requests := filepath.Join(dir, ".requests")
	if err := os.WriteFile(requests, nil, 0600); err != nil {
		t.Fatal(err)
	}
	session.now = session.now.Add(time.Hour)
	// On discovering a new list, Rust can stamp its calendar name locally.
	// Reading this last change must not write it back.
	if report, err := session.run(); err != nil || report.Pushed != 0 {
		t.Fatalf("settled move was not a no-op: %+v, %v", report, err)
	}
	rust(rustDir, "sync")
	if report, err := session.run(); err != nil || report != (registerSyncReport{}) {
		t.Fatalf("calendar and move did not settle: %+v, %v", report, err)
	}
	assertCalDAVReadOnly(t, requests)
	t.Log("Go recovered one calendar and one moved VTODO; Rust saw the new list, and neither client wrote on retry")
}

func TestCalDAVCalendarWithoutPrivateStateKeepsPendingRename(t *testing.T) {
	db := openMergeTestStore(t, t.TempDir())
	now := time.Now()
	list, err := createList(t.Context(), db, "Old name", now)
	if err != nil {
		t.Fatal(err)
	}
	id := list["id"].(string)
	stamp := syncMergeText(t, db, `SELECT stamp FROM fields WHERE kind='list' AND id=? AND field='name'`, id)
	sent, err := caldav.EncodeListState(caldav.TaskRegisters{"name": {[]byte(`"Old name"`), []byte(`"` + stamp + `"`)}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := writeField(t.Context(), db, "list", id, "name", `"New name"`, "", now); err != nil {
		t.Fatal(err)
	}
	session := calDAVExchange{ctx: t.Context(), db: db, now: now}
	remote := caldav.Calendar{Href: "/fixture/" + id + "/", Name: "Old name"}
	if pulled, err := session.mergeCalendar(id, remote, sent); err != nil || pulled != 0 {
		t.Fatalf("unchanged standard properties became a foreign edit: %d, %v", pulled, err)
	}
	if got := syncMergeText(t, db, `SELECT name FROM lists WHERE id=?`, id); got != "New name" {
		t.Fatalf("the old calendar name reverted a pending rename: %q", got)
	}
}
