package store

import (
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/juev/lists/core/internal/caldav"
)

func TestExchangeCalDAVFromRadicale(t *testing.T) {
	address := os.Getenv("LISTS_CALDAV_FIXTURE_URL")
	if address == "" {
		t.Skip("run caldav-oracle.py --go-pull")
	}
	server, err := url.Parse(address)
	if err != nil || server.Hostname() != "127.0.0.1" || server.Scheme != "http" {
		t.Fatal("expected disposable loopback Radicale")
	}
	user, pass := os.Getenv("LISTS_CALDAV_USER"), os.Getenv("LISTS_CALDAV_PASSWORD")
	db, _, now := undoFixture(t)
	ctx := t.Context()
	var file string
	if err := db.QueryRowContext(ctx, `SELECT file FROM pragma_database_list WHERE name='main'`).Scan(&file); err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(filepath.Dir(file))
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	list, _, err := CreateList(ctx, db, "Pass fixture list", now)
	if err != nil {
		t.Fatal(err)
	}
	id, err := CreateTask(ctx, db, list, "Created by Go sync pass", now)
	if err != nil {
		t.Fatal(err)
	}
	const payload = "pass bytes"
	if _, err := AddAttachmentStream(ctx, db, root, id, "pass-binary.txt", strings.NewReader(payload), int64(len(payload)), now); err != nil {
		t.Fatal(err)
	}
	first, err := ExchangeCalDAV(ctx, db, root, address, user, pass, now)
	if err != nil || first.Pulled == 0 || first.Pushed == 0 {
		t.Fatalf("Go pass did not pull and push: %+v (%v)", first, err)
	}
	var href, etag string
	if err := db.QueryRowContext(ctx, `SELECT href,etag FROM caldav_items WHERE uid=?`, id).Scan(&href, &etag); err != nil || etag == "" {
		t.Fatalf("did not cache synced task: %q/%q (%v)", href, etag, err)
	}
	raw, confirmed, err := caldav.GetObject(ctx, address, user, pass, href)
	if err != nil || confirmed != etag || !strings.Contains(raw, "SUMMARY:Created by Go sync pass") {
		t.Fatalf("synced task not visible in Radicale: %q (%v)", confirmed, err)
	}
	if idle, err := ExchangeCalDAV(ctx, db, root, address, user, pass, now.Add(time.Minute)); err != nil || idle.Pushed != 0 {
		t.Fatalf("idle pass wrote to Radicale: %+v (%v)", idle, err)
	}
	if _, confirmed, err := caldav.GetObject(ctx, address, user, pass, href); err != nil || confirmed != etag {
		t.Fatalf("idle pass changed the Go-created task: %q vs %q (%v)", confirmed, etag, err)
	}
	var rustID string
	if err := db.QueryRowContext(ctx, `SELECT id FROM tasks WHERE title=?`, "Rust CalDAV attachment fixture").Scan(&rustID); err != nil {
		t.Fatalf("Rust task was not read: %v", err)
	}
	if files, err := Attachments(ctx, db, root, rustID); err != nil || len(files) != 1 || !files[0].Present {
		t.Fatalf("Rust attachment was not read by the pass: %v (%v)", files, err)
	}
	deletedList, _, err := CreateList(ctx, db, "Temporary calendar to keep", now)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := CreateTask(ctx, db, deletedList, "Task removed with list", now); err != nil {
		t.Fatal(err)
	}
	if _, err := ExchangeCalDAV(ctx, db, root, address, user, pass, now); err != nil {
		t.Fatal(err)
	}
	var deletedHref string
	if err := db.QueryRow(`SELECT href FROM caldav_calendars WHERE list_id=?`, deletedList).Scan(&deletedHref); err != nil {
		t.Fatal(err)
	}
	const event = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Lists test//EN\r\nBEGIN:VEVENT\r\nUID:foreign-event\r\nDTSTAMP:20990101T000000Z\r\nDTSTART:20990103T090000Z\r\nSUMMARY:Foreign event\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
	eventHref := deletedHref + "foreign.ics"
	if _, err := caldav.PutObject(ctx, address, user, pass, eventHref, "", event); err != nil {
		t.Fatal(err)
	}
	if err := DeleteList(ctx, db, deletedList, now); err != nil {
		t.Fatal(err)
	}
	if _, err := ExchangeCalDAV(ctx, db, root, address, user, pass, now); err != nil {
		t.Fatal(err)
	}
	items, err := caldav.ListObjects(ctx, address, user, pass, deletedHref)
	if err != nil || len(items) != 1 || items[0].Href != eventHref {
		t.Fatalf("deleted list did not keep exactly the foreign event: %v (%v)", items, err)
	}
	if removed, err := caldav.DeleteObject(ctx, address, user, pass, eventHref, items[0].ETag); err != nil || !removed {
		t.Fatalf("fixture could not remove its foreign event: %v (%v)", removed, err)
	}
	if _, err := ExchangeCalDAV(ctx, db, root, address, user, pass, now); err != nil {
		t.Fatal(err)
	}
	if missing, err := caldav.CollectionMissing(ctx, address, user, pass, deletedHref); err != nil || !missing {
		t.Fatalf("empty deleted list calendar was not removed: %v (%v)", missing, err)
	}
	if _, err := db.Exec(`UPDATE meta SET value=? WHERE key='go_folder_vault'`, "other-exchange-fixture"); err != nil {
		t.Fatal(err)
	}
	if _, err := ExchangeCalDAV(ctx, db, root, address, user, pass, now); err == nil {
		t.Fatal("pass accepted a mismatched exchange binding")
	}

}
