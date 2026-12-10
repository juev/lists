package main

import (
	"database/sql"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/juev/lists/web/internal/caldav"
)

func TestCalDAVRejectsCalendarOutsideHome(t *testing.T) {
	session := calDAVExchange{ctx: t.Context(), db: openMergeTestStore(t, t.TempDir())}
	for _, href := range []string{"/", "/other/list/", "/home/one/two/", "/home/one%2Ftwo/", "/home/%2e%2e/"} {
		if _, report, err := session.syncCalendars("/home/", []caldav.Calendar{{Href: href}}); err == nil || report != (registerSyncReport{}) {
			t.Errorf("discovery accepted an address outside its immediate children: %s (%+v, %v)", href, report, err)
		}
	}
}

// C24: the configured endpoint stays put while the server moves its calendar home.
func TestCalDAVCollectionRelocationWithRust(t *testing.T) {
	dir, binary, rust := calDAVCollectionsFixture(t)
	writeCalDAVFixtureFile(t, filepath.Join(dir, ".home"), "/calendar/\n")
	address := startRustWebDAV(t, binary, dir).String()
	goSync, rustDir, listID, taskID := seedCalDAVCollection(t, address, rust)

	oldHome := filepath.Join(dir, "calendar")
	newHome := filepath.Join(dir, "relocated")
	name := calDAVObjectName(taskID)
	before := string(folderTestRead(t, filepath.Join(oldHome, listID, name)))
	requests := filepath.Join(dir, ".requests")
	writeCalDAVFixtureFile(t, requests, "")
	// Discovery can point somewhere else even while the old home is still
	// accessible. That is not evidence that any known list disappeared.
	if err := os.Mkdir(newHome, 0700); err != nil {
		t.Fatal(err)
	}
	writeCalDAVFixtureFile(t, filepath.Join(dir, ".home"), "/relocated/\n")
	if report, err := goSync.run(); err != nil || report != (registerSyncReport{}) {
		t.Fatalf("the old home is still usable: %+v, %v", report, err)
	}
	if got := syncMergeText(t, goSync.db, `SELECT deleted FROM lists WHERE id=?`, listID); got != "0" {
		t.Fatal("an incomplete relocation hid the original list")
	}
	assertCalDAVReadOnly(t, requests)
	if err := os.Remove(newHome); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(oldHome, newHome); err != nil {
		t.Fatal(err)
	}
	writeCalDAVFixtureFile(t, requests, "")

	if report, err := goSync.run(); err != nil || report.Pushed != 0 {
		t.Fatalf("Go did not follow the relocated calendar without writing: %+v, %v", report, err)
	}
	rust(rustDir, "sync")
	if report, err := goSync.run(); err != nil || report != (registerSyncReport{}) {
		t.Fatalf("the next Go sync did not settle: %+v, %v", report, err)
	}
	rust(rustDir, "sync")
	assertCalDAVReadOnly(t, requests)

	rustDB := importOpen(t, rustDir)
	for client, db := range map[string]*sql.DB{"Go": goSync.db, "Rust": rustDB} {
		if got := syncMergeText(t, db, `SELECT name || ':' || sort FROM lists WHERE id=? AND deleted=0`, listID); got != "Project:due" {
			t.Errorf("%s lost the list or its settings: %q", client, got)
		}
		if got := syncMergeText(t, db, `SELECT eff_list || ':' || title FROM tasks WHERE id=? AND eff_deleted=0 AND purged=0`, taskID); got != listID+":Review" {
			t.Errorf("%s lost the task or changed its list: %q", client, got)
		}
		if got := syncMergeText(t, db, `SELECT count(*) FROM tasks WHERE eff_deleted=0 AND purged=0`); got != "1" {
			t.Errorf("%s duplicated the task: %s active tasks", client, got)
		}
	}
	if got := string(folderTestRead(t, filepath.Join(newHome, listID, name))); got != before {
		t.Fatal("relocation changed the stored VTODO")
	}
	if _, err := os.Stat(oldHome); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("a client recreated the old calendar home: %v", err)
	}
	t.Log("Go and Rust kept the same list, settings and single task; neither wrote during or after relocation")
}

func TestCalDAVMissingCollectionDoesNotComeBack(t *testing.T) {
	dir, binary, rust := calDAVCollectionsFixture(t)
	address := startRustWebDAV(t, binary, dir).String() + "/calendar/"
	goSync, rustDir, listID, taskID := seedCalDAVCollection(t, address, rust)
	collection := filepath.Join(dir, "calendar", listID)
	if err := os.Rename(collection, filepath.Join(dir, "removed")); err != nil {
		t.Fatal(err)
	}
	requests := filepath.Join(dir, ".requests")
	writeCalDAVFixtureFile(t, requests, "")
	if report, err := goSync.run(); err != nil || report != (registerSyncReport{Pulled: 2}) {
		t.Fatalf("Go did not apply the missing calendar and task: %+v, %v", report, err)
	}
	rust(rustDir, "sync")
	if report, err := goSync.run(); err != nil || report != (registerSyncReport{}) {
		t.Fatalf("a repeated pass tried to recreate the missing calendar: %+v, %v", report, err)
	}
	assertCalDAVReadOnly(t, requests)
	rustDB := importOpen(t, rustDir)
	for client, db := range map[string]*sql.DB{"Go": goSync.db, "Rust": rustDB} {
		if got := syncMergeText(t, db, `SELECT deleted FROM lists WHERE id=?`, listID); got != "1" {
			t.Errorf("%s kept a list without a calendar: %q", client, got)
		}
		if got := syncMergeText(t, db, `SELECT deleted FROM tasks WHERE id=?`, taskID); got != "1" {
			t.Errorf("%s kept a task without a calendar: %q", client, got)
		}
	}
}

func TestCalDAVRestoredTaskSurvivesItsListDeletion(t *testing.T) {
	dir, binary, rust := calDAVCollectionsFixture(t)
	address := startRustWebDAV(t, binary, dir).String() + "/calendar/"
	goSync, peerDir, listID, taskID := seedCalDAVCollection(t, address, rust)
	now := goSync.now.Add(time.Second)
	if err := deleteList(t.Context(), goSync.db, listID, now); err != nil {
		t.Fatal(err)
	}
	if _, err := writeField(t.Context(), goSync.db, "task", taskID, "deleted", "false", "", now); err != nil {
		t.Fatal(err)
	}
	home, found, err := goSync.discoverCalendars()
	if err != nil {
		t.Fatal(err)
	}
	for _, calendar := range found {
		if calDAVListID(calendar.Href) == listID {
			if _, wrote, err := goSync.publishCalendar(home, listID, calendar, ""); err != nil || !wrote {
				t.Fatalf("publish the deletion before moving the restored task: %v", err)
			}
		}
	}
	peer := goSync
	peer.db, peer.root, peer.now = importOpen(t, peerDir), openFolderTestRoot(t, peerDir), now.Add(time.Second)
	if report, err := peer.run(); err != nil || report.Pushed != 0 {
		t.Fatalf("a peer that sees the deleted list before the restored task wrote to the server: %+v, %v", report, err)
	}
	if report, err := goSync.run(); err != nil {
		t.Fatalf("sync the restored task: %+v, %v", report, err)
	}
	if report, err := peer.run(); err != nil {
		t.Fatalf("receive the restored task: %+v, %v", report, err)
	}
	for _, db := range []*sql.DB{goSync.db, peer.db} {
		if got := syncMergeText(t, db, `SELECT eff_list || ':' || deleted FROM tasks WHERE id=?`, taskID); got != "inbox:0" {
			t.Fatalf("the restored task is no longer active in Inbox: %s", got)
		}
	}
	body := folderTestRead(t, filepath.Join(dir, "calendar", "lists-inbox", calDAVObjectName(taskID)))
	if !strings.Contains(string(body), "UID:"+taskID+"\r\n") {
		t.Fatal("the restored task was removed instead of moved to Inbox")
	}
}

func TestCalDAVForeignReplacementInRetiredCalendar(t *testing.T) {
	dir, binary, rust := calDAVCollectionsFixture(t)
	address := startRustWebDAV(t, binary, dir).String() + "/calendar/"
	goSync, _, listID, taskID := seedCalDAVCollection(t, address, rust)
	if err := deleteList(t.Context(), goSync.db, listID, goSync.now.Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "calendar", listID, calDAVObjectName(taskID))
	const body = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VTODO\r\nUID:foreign-task\r\nSUMMARY:Foreign task\r\nEND:VTODO\r\nEND:VCALENDAR\r\n"
	writeCalDAVFixtureFile(t, path, body)
	for range 2 {
		if report, err := goSync.run(); err != nil {
			t.Fatalf("foreign replacement blocked sync: %+v, %v", report, err)
		}
	}
	if got := string(folderTestRead(t, path)); got != body {
		t.Fatal("Go wrote over a foreign VTODO that reused an old href")
	}
}

// C15: Go publishes the list tombstone for Rust and retires only an empty collection.
func TestCalDAVDeletedCollectionKeepsForeignEventWithRust(t *testing.T) {
	dir, binary, rust := calDAVCollectionsFixture(t)
	upstream := startRustWebDAV(t, binary, dir)
	var collectionDeletes atomic.Int32
	const emptyTag = `"empty-calendar"`
	isCalendar := func(href string) bool { return path.Dir(strings.TrimRight(href, "/")) == "/calendar" }
	proxy := &httputil.ReverseProxy{
		Rewrite: func(req *httputil.ProxyRequest) { req.SetURL(upstream) },
		ModifyResponse: func(response *http.Response) error {
			request := response.Request
			if request.Method != "PROPFIND" || !isCalendar(request.URL.Path) ||
				request.Header.Get("Depth") != "1" || response.StatusCode != http.StatusMultiStatus {
				return nil
			}
			body, err := io.ReadAll(response.Body)
			response.Body.Close()
			if err != nil {
				return err
			}
			// The Rust fixture lists the collection itself first and has no
			// collection ETag; add one only to that response, never to a child.
			tag := `"occupied-calendar"`
			if strings.Count(string(body), "<d:response>") == 1 {
				tag = emptyTag
			}
			xml := strings.Replace(string(body), "</d:prop>", "<d:getetag>"+tag+"</d:getetag></d:prop>", 1)
			response.Body = io.NopCloser(strings.NewReader(xml))
			response.ContentLength = int64(len(xml))
			response.Header.Set("Content-Length", strconv.Itoa(len(xml)))
			return nil
		},
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !isCalendar(r.URL.Path) || (r.Method != http.MethodGet && r.Method != http.MethodDelete) {
			proxy.ServeHTTP(w, r)
			return
		}
		if r.Method == http.MethodDelete {
			collectionDeletes.Add(1)
		}
		entries, err := os.ReadDir(filepath.Join(dir, filepath.FromSlash(strings.Trim(r.URL.Path, "/"))))
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		for _, entry := range entries {
			if !strings.HasPrefix(entry.Name(), ".") {
				http.Error(w, "collection is not empty", http.StatusPreconditionFailed)
				return
			}
		}
		if r.Method == http.MethodGet {
			// The fixture does not export collections over GET.
			w.Header().Set("Content-Type", "text/calendar")
			w.Header().Set("ETag", emptyTag)
			_, _ = io.WriteString(w, "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n")
			return
		}
		// The Rust fixture deletes a directory recursively and ignores If-Match for it.
		if r.Header.Get("If-Match") != emptyTag {
			http.Error(w, "empty collection ETag required", http.StatusPreconditionFailed)
			return
		}
		proxy.ServeHTTP(w, r)
	}))
	defer server.Close()
	goSync, rustDir, listID, taskID := seedCalDAVCollection(t, server.URL+"/calendar/", rust)
	collection := filepath.Join(dir, "calendar", listID)
	event := filepath.Join(collection, "meeting.ics")
	const eventBody = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Other//Client//EN\r\nBEGIN:VEVENT\r\nUID:meeting\r\nSUMMARY:Meeting\r\nDTSTART:20261007T100000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
	writeCalDAVFixtureFile(t, event, eventBody)

	if err := deleteList(t.Context(), goSync.db, listID, goSync.now.Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	if report, err := goSync.run(); err != nil {
		t.Fatalf("Go could not sync the deletion: %+v, %v", report, err)
	}
	rust(rustDir, "sync")
	rustDB := importOpen(t, rustDir)
	if got := syncMergeText(t, rustDB, `SELECT deleted FROM lists WHERE id=?`, listID); got != "1" {
		t.Errorf("Rust did not apply Go's list tombstone: deleted=%s", got)
	}
	if got := syncMergeText(t, rustDB, `SELECT deleted FROM tasks WHERE id=? AND purged=0`, taskID); got != "1" {
		t.Errorf("Rust did not move the deleted list's task to Trash: deleted=%s", got)
	}
	if got := string(folderTestRead(t, event)); got != eventBody {
		t.Fatal("sync changed the foreign VEVENT")
	}
	if _, err := os.Stat(filepath.Join(collection, calDAVObjectName(taskID))); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("sync did not remove the deleted list's VTODO: %v", err)
	}
	if got := collectionDeletes.Load(); got != 0 {
		t.Fatalf("sync attempted %d collection deletions with a foreign VEVENT present", got)
	}
	if t.Failed() {
		return
	}

	foreignTask := filepath.Join(collection, "foreign.ics")
	const foreignBody = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VTODO\r\nUID:foreign-task\r\nSUMMARY:Foreign task\r\nEND:VTODO\r\nEND:VCALENDAR\r\n"
	writeCalDAVFixtureFile(t, foreignTask, foreignBody)
	if err := os.Remove(event); err != nil {
		t.Fatal(err)
	}
	if report, err := goSync.run(); err != nil || report != (registerSyncReport{}) || collectionDeletes.Load() != 0 {
		t.Fatalf("Go tried to import a task or retire its occupied calendar: %+v, %v", report, err)
	}
	if got := string(folderTestRead(t, foreignTask)); got != foreignBody {
		t.Fatal("sync changed the foreign VTODO")
	}
	if err := os.Remove(foreignTask); err != nil {
		t.Fatal(err)
	}
	if report, err := goSync.run(); err != nil {
		t.Fatalf("Go could not retire the now empty collection: %+v, %v", report, err)
	}
	if got := collectionDeletes.Load(); got != 1 {
		t.Errorf("expected exactly one conditional collection DELETE, got %d", got)
	}
	if _, err := os.Stat(collection); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("the empty collection still exists: %v", err)
	}
	if info, err := os.Stat(filepath.Join(dir, "calendar", "lists-inbox")); err != nil || !info.IsDir() {
		t.Fatalf("sync damaged the unrelated Inbox collection: %v", err)
	}
	t.Log("Rust received the deletion, both foreign objects were preserved, and Go removed only the empty calendar")
}

func calDAVCollectionsFixture(t *testing.T) (string, string, func(string, ...string) string) {
	t.Helper()
	cli, dav := os.Getenv("LISTS_RUST_READER"), os.Getenv("LISTS_RUST_WEBDAV")
	if cli == "" || dav == "" {
		t.Skip("set LISTS_RUST_READER and LISTS_RUST_WEBDAV to the compiled Rust examples")
	}
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, "calendar"), 0700); err != nil {
		t.Fatal(err)
	}
	return dir, dav, rustWebDAVCLI(t, cli)
}

func seedCalDAVCollection(t *testing.T, address string, rust func(string, ...string) string) (calDAVExchange, string, string, string) {
	t.Helper()
	goDir, rustDir := t.TempDir(), t.TempDir()
	taskID := strings.TrimSpace(rust(goDir, "add", "Review"))
	rust(goDir, "caldav", address, "user")
	db := importOpen(t, goDir)
	now := time.Now()
	list, err := createList(t.Context(), db, "Project", now)
	if err != nil {
		t.Fatal(err)
	}
	listID := list["id"].(string)
	if _, err := writeField(t.Context(), db, "list", listID, "sort", `"due"`, "", now); err != nil {
		t.Fatal(err)
	}
	if _, err := moveTask(t.Context(), db, taskID, listID, false, now); err != nil {
		t.Fatal(err)
	}
	sync := calDAVExchange{ctx: t.Context(), db: db, root: openFolderTestRoot(t, goDir), address: address, user: "user", password: "secret", now: now}
	if report, err := sync.run(); err != nil {
		t.Fatalf("bootstrap the Go collection: %+v, %v", report, err)
	}
	rust(rustDir, "caldav", address, "user")
	rust(rustDir, "sync")
	if got := rust(rustDir, "list"); got != listID+"\t\tReview\n" {
		t.Fatalf("Rust did not see the original VTODO: %q", got)
	}
	if report, err := sync.run(); err != nil {
		t.Fatalf("settle the Go collection: %+v, %v", report, err)
	}
	rust(rustDir, "sync")
	return sync, rustDir, listID, taskID
}

func writeCalDAVFixtureFile(t *testing.T, path, body string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(body), 0600); err != nil {
		t.Fatal(err)
	}
}
