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
	if _, err := db.Exec(`UPDATE meta SET value=? WHERE key='go_folder_vault'`, "other-exchange-fixture"); err != nil {
		t.Fatal(err)
	}
	if _, err := ExchangeCalDAV(ctx, db, root, address, user, pass, now); err == nil {
		t.Fatal("pass accepted a mismatched exchange binding")
	}

}
