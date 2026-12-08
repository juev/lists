package store

import (
	"database/sql"
	"encoding/base64"
	"errors"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/juev/lists/core/internal/caldav"
)

func TestMaterializeRustCalDAVFromRadicale(t *testing.T) {
	address := os.Getenv("LISTS_CALDAV_FIXTURE_URL")
	if address == "" {
		t.Skip("run caldav-oracle.py --go-pull")
	}
	base, err := url.Parse(address)
	if err != nil || base.Hostname() != "127.0.0.1" || base.Scheme != "http" {
		t.Fatal("expected the disposable loopback Radicale URL")
	}
	db, _, now := undoFixture(t)
	ctx := t.Context()
	user, pass := os.Getenv("LISTS_CALDAV_USER"), os.Getenv("LISTS_CALDAV_PASSWORD")
	home, calendars, err := caldav.Discover(ctx, address, user, pass)
	if err != nil {
		t.Fatal(err)
	}
	var inbox, fixtureList string
	for _, c := range calendars {
		id, err := mergeCalDAVCalendar(ctx, db, c, now)
		if err != nil {
			t.Fatal(err)
		}
		if id == "inbox" {
			inbox = c.Href
		}
		if c.Name == "Rust CalDAV fixture list" {
			fixtureList = id
			if !strings.HasSuffix(c.Href, "/"+id+"/") {
				t.Fatalf("Rust list identity did not survive the calendar mapping: %q", id)
			}
		}
	}
	if inbox == "" {
		t.Fatal("Rust did not publish the Inbox calendar")
	}
	var color, sort string
	if err := db.QueryRowContext(ctx, `SELECT color,sort FROM lists WHERE id=?`, fixtureList).Scan(&color, &sort); err != nil || color != "#FF9500" || sort != "due" {
		t.Fatalf("Rust calendar settings did not reach Go: %q/%q (%v)", color, sort, err)
	}
	var file string
	if err := db.QueryRowContext(ctx, `SELECT file FROM pragma_database_list WHERE name='main'`).Scan(&file); err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(filepath.Dir(file))
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	count, objects, err := pullCalDAVCalendar(ctx, db, root, address, user, pass, inbox, "inbox", now)
	if err != nil || count != 2 || len(objects) != 2 {
		t.Fatalf("expected two applied Rust VTODOs: count=%d, objects=%v (%v)", count, objects, err)
	}
	if count, _, err := pullCalDAVCalendar(ctx, db, root, address, user, pass, inbox, "inbox", now); err != nil || count != 0 {
		t.Fatalf("same calendar pull replayed objects: %d (%v)", count, err)
	}
	var body, etag, href, uid string
	for _, object := range objects {
		raw, version, err := caldav.GetObject(ctx, address, user, pass, object.Href)
		if err != nil || version == "" || version != object.ETag {
			t.Fatalf("Rust object GET did not match the listing ETag: %v", err)
		}
		calendar, err := caldav.ParseCalendar(raw)
		if err != nil {
			t.Fatal(err)
		}
		remote := caldav.ReadTask(calendar, time.UTC)
		if remote == nil || remote.State == nil {
			t.Fatal("Rust object has no Lists state")
		}
		switch remote.Title {
		case "Rust CalDAV fixture":
			body, etag, href, uid = raw, version, object.Href, remote.UID
		case "Rust CalDAV attachment fixture":
			files, err := Attachments(ctx, db, root, remote.UID)
			if err != nil || len(files) != 1 || !files[0].Present || files[0].Name != "radicale-attachment.txt" {
				t.Fatalf("Rust attachment did not materialize: %+v (%v)", files, err)
			}
			_, data, err := OpenAttachment(ctx, db, root, remote.UID, files[0].ID)
			if err != nil {
				t.Fatal(err)
			}
			payload, err := io.ReadAll(data)
			if err := errors.Join(err, data.Close()); err != nil || string(payload) != "Rust CalDAV attachment bytes" {
				t.Fatalf("Rust attachment bytes differ: %v", err)
			}
		default:
			t.Fatalf("unexpected fixture task %q", remote.Title)
		}
	}
	if applied, err := mergeCalDAVObject(ctx, db, root, "inbox", inbox, href, etag, body, now); err != nil || applied {
		t.Fatalf("same Rust object replay: %v (%v)", applied, err)
	}
	got, err := ReadTask(ctx, db, uid)
	if err != nil || got.Title != "Rust CalDAV fixture" || got.DueText() != "2099-01-31T18:30" ||
		got.Remind == nil || *got.Remind != "2099-01-31T17:00" {
		t.Fatalf("materialized Rust VTODO: %+v (%v)", got, err)
	}
	if err := RenameTask(ctx, db, uid, "Go CalDAV fixture edit", now); err != nil {
		t.Fatal(err)
	}
	peer := strings.Replace(body, "END:VTODO", "DESCRIPTION:Concurrent CalDAV edit\r\nEND:VTODO", 1)
	if peer == body {
		t.Fatal("fixture does not have a VTODO boundary")
	}
	if _, err := caldav.PutObject(ctx, address, user, pass, href, etag, peer); err != nil {
		t.Fatalf("publish concurrent peer edit: %v", err)
	}
	if changed, err := pushCalDAVTask(ctx, db, root, address, user, pass, "inbox", inbox, href, uid, etag, body, now); err != nil || !changed {
		t.Fatalf("conditional retry did not merge the peer edit: %v (%v)", changed, err)
	}
	updated, updatedETag, err := caldav.GetObject(ctx, address, user, pass, href)
	if err != nil {
		t.Fatal(err)
	}
	verified, err := caldav.ParseCalendar(updated)
	if err != nil {
		t.Fatal(err)
	}
	if task := caldav.ReadTask(verified, time.UTC); task == nil || task.Title != "Go CalDAV fixture edit" || task.Notes != "Concurrent CalDAV edit" {
		t.Fatalf("server lost one of the concurrent edits: %+v", task)
	}
	var cachedETag string
	if err := db.QueryRowContext(ctx, `SELECT etag FROM caldav_items WHERE href=? AND uid=?`, href, uid).Scan(&cachedETag); err != nil || cachedETag != updatedETag || updatedETag == etag || updatedETag == "" {
		t.Fatalf("cache did not advance to the write response version: %q vs %q (%v)", cachedETag, updatedETag, err)
	}
	if _, err := caldav.PutObject(ctx, address, user, pass, href, etag, body); !errors.Is(err, caldav.ErrConflict) {
		t.Fatalf("stale PUT did not return a version conflict: %v", err)
	}
	if changed, err := pushCalDAVTask(ctx, db, root, address, user, pass, "inbox", inbox, href, uid, updatedETag, updated, now.Add(time.Hour)); err != nil || changed {
		t.Fatalf("idle pass: %v (%v)", changed, err)
	}
	if _, current, err := caldav.GetObject(ctx, address, user, pass, href); err != nil || current != updatedETag {
		t.Fatalf("idle pass rewrote a VTODO: %q vs %q (%v)", current, updatedETag, err)
	}
	created, err := CreateTask(ctx, db, "inbox", "Created in Go", now)
	if err != nil {
		t.Fatal(err)
	}
	const outgoing = "Go CalDAV attachment bytes"
	if _, err := AddAttachmentStream(ctx, db, root, created, "go-caldav.txt", strings.NewReader(outgoing), int64(len(outgoing)), now); err != nil {
		t.Fatal(err)
	}
	newBody, err := renderCalDAVTask(ctx, db, root, created, "", now)
	if err != nil {
		t.Fatalf("render Go task with attachment: %v", err)
	}
	if _, err := caldav.PutObject(ctx, address, user, pass, inbox+created+".ics", "", newBody); err != nil {
		t.Fatalf("conditional create: %v", err)
	}
	list, _, err := CreateList(ctx, db, "Go list & <calendar>", now)
	if err != nil {
		t.Fatal(err)
	}
	if err := SetListField(ctx, db, list, "color", "#00AAFF", now); err != nil {
		t.Fatal(err)
	}
	if err := SetListField(ctx, db, list, "sort", "priority", now); err != nil {
		t.Fatal(err)
	}
	href, err = createCalDAVCalendar(ctx, db, address, user, pass, home, list)
	if err != nil || href != home+list+"/" {
		t.Fatalf("Go calendar was not created at its list ID: %q (%v)", href, err)
	}
	_, refreshed, err := caldav.Discover(ctx, address, user, pass)
	if err != nil {
		t.Fatal(err)
	}
	index := slices.IndexFunc(refreshed, func(c caldav.Calendar) bool {
		return c.Href == href && c.Name == "Go list & <calendar>" && c.Color == "#00AAFF" && c.State != ""
	})
	if index < 0 {
		t.Fatal("Radicale did not retain the Go calendar properties")
	}
	if err := SetListField(ctx, db, list, "name", "Go list & <renamed>", now); err != nil {
		t.Fatal(err)
	}
	if err := SetListField(ctx, db, list, "color", "#7733FF", now); err != nil {
		t.Fatal(err)
	}
	if changed, err := updateCalDAVCalendar(ctx, db, address, user, pass, list, refreshed[index]); err != nil || !changed {
		t.Fatalf("calendar edit did not reach Radicale: %v (%v)", changed, err)
	}
	_, refreshed, err = caldav.Discover(ctx, address, user, pass)
	if err != nil {
		t.Fatal(err)
	}
	index = slices.IndexFunc(refreshed, func(c caldav.Calendar) bool {
		return c.Href == href && c.Name == "Go list & <renamed>" && c.Color == "#7733FF"
	})
	if index < 0 {
		t.Fatal("Radicale did not retain the calendar edit")
	}
	if changed, err := updateCalDAVCalendar(ctx, db, address, user, pass, list, refreshed[index]); err != nil || changed {
		t.Fatalf("calendar update replay: %v (%v)", changed, err)
	}
	const disposable = "removed-fixture"
	removedHref := href + disposable + ".ics"
	const pending = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Lists test//EN\r\nBEGIN:VTODO\r\nUID:" + disposable + "\r\nSUMMARY:Remove from server\r\nEND:VTODO\r\nEND:VCALENDAR\r\n"
	if _, err := caldav.PutObject(ctx, address, user, pass, removedHref, "", pending); err != nil {
		t.Fatal(err)
	}
	count, seen, err := pullCalDAVCalendar(ctx, db, root, address, user, pass, href, list, now)
	if err != nil || count != 1 || len(seen) != 1 || seen[0].ETag == "" {
		t.Fatalf("could not seed the removal fixture: %d/%v (%v)", count, seen, err)
	}
	if _, err := caldav.DeleteObject(ctx, address, user, pass, removedHref, `"stale"`); !errors.Is(err, caldav.ErrConflict) {
		t.Fatalf("remote deletion did not reject a stale ETag: %v", err)
	}
	if removed, err := caldav.DeleteObject(ctx, address, user, pass, removedHref, seen[0].ETag); err != nil || !removed {
		t.Fatalf("remote deletion with the listed ETag: %v (%v)", removed, err)
	}
	if err := RenameTask(ctx, db, disposable, "Local edit in Trash", now); err != nil {
		t.Fatal(err)
	}
	_, seen, err = pullCalDAVCalendar(ctx, db, root, address, user, pass, href, list, now)
	if err != nil || len(seen) != 0 {
		t.Fatalf("deleted Radicale object remained in the listing: %v (%v)", seen, err)
	}
	if err := reconcileCalDAVMissingObjects(ctx, db, map[string][]caldav.ObjectRef{href: seen}, now); err != nil {
		t.Fatal(err)
	}
	var deleted bool
	var title string
	if err := db.QueryRow(`SELECT deleted,title FROM tasks WHERE id=?`, disposable).Scan(&deleted, &title); err != nil || !deleted || title != "Local edit in Trash" {
		t.Fatalf("confirmed deletion did not preserve the local edit in Trash: %v/%q (%v)", deleted, title, err)
	}
}

func TestRenderCalDAVTaskRefusesToDropAttachmentState(t *testing.T) {
	db, _, now := undoFixture(t)
	ctx := t.Context()
	uid, err := CreateTask(ctx, db, "inbox", "Attachment task", now)
	if err != nil {
		t.Fatal(err)
	}
	encoded := base64.StdEncoding.EncodeToString([]byte(`{"f":{},"a":{"attachment":{}}}`))
	previous := "BEGIN:VCALENDAR\nBEGIN:VTODO\nUID:" + uid + "\nX-LISTS-STATE:" + encoded + "\nEND:VTODO\nEND:VCALENDAR\n"
	if body, err := renderCalDAVTask(ctx, db, nil, uid, previous, now); err == nil || body != "" {
		t.Fatal("render discarded the remote attachment state")
	}
	if _, err := db.ExecContext(ctx, `INSERT INTO attachments(id,task_id) VALUES ('attachment',?)`, uid); err != nil {
		t.Fatal(err)
	}
	if body, err := renderCalDAVTask(ctx, db, nil, uid, "", now); err == nil || body != "" {
		t.Fatal("render discarded the local attachment state")
	}
}

func TestCalDAVRenderKeepsRemoteBytesUntilAttachmentIsRemoved(t *testing.T) {
	ctx, dir, now := t.Context(), filepath.Join(t.TempDir(), "data"), time.Now()
	if err := Initialize(ctx, dir, now); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite3", filepath.Join(dir, "lists.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	uid, err := CreateTask(ctx, db, "inbox", "Attachment task", now)
	if err != nil {
		t.Fatal(err)
	}
	const content = "remote content"
	att, err := AddAttachmentStream(ctx, db, root, uid, "remote.txt", strings.NewReader(content), int64(len(content)), now)
	if err != nil {
		t.Fatal(err)
	}
	const foreign = "ATTACH:https://example.com/keep.pdf"
	base := "BEGIN:VCALENDAR\nBEGIN:VTODO\nUID:" + uid + "\n" + foreign + "\nEND:VTODO\nEND:VCALENDAR\n"
	body, err := renderCalDAVTask(ctx, db, root, uid, base, now)
	if err != nil {
		t.Fatal(err)
	}
	path, err := blobPath(att.digest)
	if err != nil {
		t.Fatal(err)
	}
	if err := root.Remove(path); err != nil {
		t.Fatal(err)
	}
	for _, removed := range []bool{false, true} {
		if removed {
			if err := RemoveAttachment(ctx, db, att.ID, now); err != nil {
				t.Fatal(err)
			}
		}
		next, err := renderCalDAVTask(ctx, db, root, uid, body, now)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(next, "\r\n"+foreign+"\r\n") {
			t.Fatal("render dropped the foreign attachment")
		}
		parsed, err := caldav.ParseCalendar(next)
		if err != nil {
			t.Fatal(err)
		}
		blobs := caldav.AttachmentBlobs(parsed)
		if removed && len(blobs) != 0 || !removed && string(blobs[att.digest]) != content {
			t.Fatalf("unexpected managed bytes (removed=%v): %v", removed, blobs)
		}
	}
}

func TestCalDAVForeignFieldsCompareWithEmbeddedState(t *testing.T) {
	db, _, now := undoFixture(t)
	ctx := t.Context()
	id, err := CreateTask(ctx, db, "inbox", "Newer local title", now)
	if err != nil {
		t.Fatal(err)
	}
	if err := SetTaskDate(ctx, db, id, "remind", "2099-01-30", now); err != nil {
		t.Fatal(err)
	}
	state := `{"f":{"title":["Previously sent","000000000001-0000-aaaaaaaaaaaa"],"due":["2099-01-31","000000000001-0001-aaaaaaaaaaaa"],"tag:drop":[true,"000000000001-0002-aaaaaaaaaaaa"]}}`
	calendar, err := caldav.ParseCalendar("BEGIN:VCALENDAR\nBEGIN:VTODO\nUID:" + id + "\n" +
		"SUMMARY:Previously sent\nDESCRIPTION:Foreign notes\nDUE:20990201\nPRIORITY:2\nCATEGORIES:new\nX-LISTS-STATE:" +
		base64.StdEncoding.EncodeToString([]byte(state)) + "\nEND:VTODO\nEND:VCALENDAR\n")
	if err != nil {
		t.Fatal(err)
	}
	if err := writeTransaction(ctx, db, func(tx *sql.Tx) error {
		return mergeCalDAVTaskFields(ctx, tx, "inbox", caldav.ReadTask(calendar, time.UTC), now)
	}); err != nil {
		t.Fatal(err)
	}
	got, err := ReadTask(ctx, db, id)
	if err != nil || got.Title != "Newer local title" || got.Notes != "Foreign notes" || got.DueText() != "2099-02-01" ||
		got.Priority != 3 || got.Remind == nil || *got.Remind != "2099-01-30" || !slices.Equal(got.Tags, []string{"new"}) {
		t.Fatalf("foreign edit did not merge with local state: %+v (%v)", got, err)
	}
}

func TestCalDAVForeignTaskWithoutState(t *testing.T) {
	db, _, now := undoFixture(t)
	ctx := t.Context()
	list, _, err := CreateList(ctx, db, "Work", now)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := CreateTask(ctx, db, list, "Existing", now); err != nil {
		t.Fatal(err)
	}
	const uid = "foreign-task"
	merge := func(properties string) {
		t.Helper()
		calendar, err := caldav.ParseCalendar("BEGIN:VCALENDAR\nBEGIN:VTODO\nUID:" + uid + "\n" + properties + "END:VTODO\nEND:VCALENDAR\n")
		if err != nil {
			t.Fatal(err)
		}
		if err := writeTransaction(ctx, db, func(tx *sql.Tx) error {
			return mergeCalDAVTaskFields(ctx, tx, list, caldav.ReadTask(calendar, time.UTC), now)
		}); err != nil {
			t.Fatal(err)
		}
	}
	merge("SUMMARY:Foreign task\nDTSTART:20990101\nDUE:20990102\nCATEGORIES:first\n")
	var appended bool
	if err := db.QueryRowContext(ctx, `SELECT t.pos>e.pos FROM tasks t JOIN tasks e ON e.eff_list=t.eff_list WHERE t.id=? AND e.title='Existing'`, uid).
		Scan(&appended); err != nil || !appended {
		t.Fatalf("foreign task was not appended to the calendar list: %v", err)
	}
	if err := SetTaskDate(ctx, db, uid, "remind", "2099-01-01", now); err != nil {
		t.Fatal(err)
	}
	merge("SUMMARY:Renamed\n")
	stamp := func() string {
		t.Helper()
		var stamp string
		if err := db.QueryRowContext(ctx, `SELECT max(stamp) FROM fields WHERE kind='task' AND id=?`, uid).Scan(&stamp); err != nil {
			t.Fatal(err)
		}
		return stamp
	}
	before := stamp()
	merge("SUMMARY:Renamed\n")
	got, err := ReadTask(ctx, db, uid)
	if err != nil || got.ListID != list || got.Title != "Renamed" || got.Start != nil || got.Due != nil ||
		len(got.Tags) != 0 || got.Remind == nil || *got.Remind != "2099-01-01" || stamp() != before {
		t.Fatalf("unexpected stateless merge or replay: %+v (%v)", got, err)
	}
}

func TestMaterializeCalDAVTaskRegisters(t *testing.T) {
	db, _, now := undoFixture(t)
	ctx := t.Context()
	const uid = "caldav-fixture"
	const original = `{"f":{"title":["Remote title","000000000001-0000-aaaaaaaaaaaa"],"due":["2099-01-31","000000000001-0001-aaaaaaaaaaaa"]}}`
	const updated = `{"f":{"title":["Stale title","000000000001-0000-aaaaaaaaaaaa"],"due":["2099-02-01","000000000002-0000-aaaaaaaaaaaa"]}}`
	apply := func(body string) (int, error) {
		t.Helper()
		calendar, err := caldav.ParseCalendar("BEGIN:VCALENDAR\nBEGIN:VTODO\nUID:" + uid + "\nX-LISTS-STATE:" + base64.StdEncoding.EncodeToString([]byte(body)) + "\nEND:VTODO\nEND:VCALENDAR\n")
		if err != nil {
			t.Fatal(err)
		}
		remote := caldav.ReadTask(calendar, time.UTC)
		if remote == nil || remote.State == nil {
			t.Fatal("missing task state fixture")
		}
		var changed int
		err = writeTransaction(ctx, db, func(tx *sql.Tx) error {
			var err error
			changed, err = applyCalDAVTaskRegisters(ctx, tx, remote)
			return err
		})
		return changed, err
	}
	check := func(title, due string, titleDirty int) {
		t.Helper()
		got, err := ReadTask(ctx, db, uid)
		if err != nil || got.Title != title || got.DueText() != due || got.ListID != "inbox" {
			t.Fatalf("task projection: %+v (%v)", got, err)
		}
		var titleValue, dueValue string
		var titleFlag, dueFlag int
		if err := db.QueryRowContext(ctx, `SELECT json_extract(t.value,'$'),json_extract(d.value,'$'),t.dirty,d.dirty
			FROM fields t JOIN fields d USING(kind,id) WHERE t.kind='task' AND t.id=? AND t.field='title' AND d.field='due'`, uid).
			Scan(&titleValue, &dueValue, &titleFlag, &dueFlag); err != nil || titleValue != title || dueValue != due || titleFlag != titleDirty || dueFlag != 0 {
			t.Fatalf("registers: %q/%q, dirty %d/%d (%v)", titleValue, dueValue, titleFlag, dueFlag, err)
		}
	}
	if n, err := apply(original); err != nil || n != 2 {
		t.Fatalf("apply first VTODO: %d (%v)", n, err)
	}
	check("Remote title", "2099-01-31", 0)
	if err := RenameTask(ctx, db, uid, "Local title", now); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`CREATE TRIGGER reject_caldav BEFORE UPDATE OF due ON tasks BEGIN SELECT RAISE(IGNORE); END`); err != nil {
		t.Fatal(err)
	}
	if _, err := apply(updated); err == nil {
		t.Fatal("failed projection did not abort VTODO application")
	}
	check("Local title", "2099-01-31", 1)
	if _, err := db.Exec(`DROP TRIGGER reject_caldav`); err != nil {
		t.Fatal(err)
	}
	if n, err := apply(updated); err != nil || n != 1 {
		t.Fatalf("retry VTODO: %d (%v)", n, err)
	}
	if n, err := apply(updated); err != nil || n != 0 {
		t.Fatalf("replayed VTODO rewrote registers: %d (%v)", n, err)
	}
	check("Local title", "2099-02-01", 1)
	if reader := os.Getenv("LISTS_RUST_READER"); reader != "" {
		var file string
		if err := db.QueryRow(`SELECT file FROM pragma_database_list WHERE name='main'`).Scan(&file); err != nil {
			t.Fatal(err)
		}
		out, err := exec.CommandContext(ctx, reader, filepath.Dir(file), "list").CombinedOutput()
		if err != nil || string(out) != "inbox\t2099-02-01\tLocal title\n" {
			t.Fatalf("Rust did not read the merged VTODO: %s (%v)", out, err)
		}
	}
}
