package main

import (
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/juev/lists/web/internal/caldav"
	"github.com/juev/lists/web/internal/store"
)

func TestCalDAVExchangeWithRust(t *testing.T) {
	cli, dav := os.Getenv("LISTS_RUST_READER"), os.Getenv("LISTS_RUST_WEBDAV")
	if cli == "" || dav == "" {
		t.Skip("set LISTS_RUST_READER and LISTS_RUST_WEBDAV to the compiled Rust examples")
	}
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, "calendar"), 0700); err != nil {
		t.Fatal(err)
	}
	address := startRustWebDAV(t, dav, dir).String() + "/calendar/"
	rust := rustWebDAVCLI(t, cli)
	goDir, rustDir := t.TempDir(), t.TempDir()
	id := strings.TrimSpace(rust(goDir, "add", "Исходная задача"))
	rust(goDir, "note", id, "Original note")
	rust(goDir, "caldav", address, "user")
	rust(goDir, "sync")
	rust(rustDir, "caldav", address, "user")
	rust(rustDir, "sync")
	rust(rustDir, "note", id, "Правка из Rust")
	other := strings.TrimSpace(rust(rustDir, "add", "Создано в Rust"))
	input := filepath.Join(t.TempDir(), "inline.txt")
	const inline = "inline CalDAV attachment from Rust\n"
	if err := os.WriteFile(input, []byte(inline), 0600); err != nil {
		t.Fatal(err)
	}
	attachment := strings.TrimSpace(rust(rustDir, "attach", other, input))
	rust(rustDir, "sync")

	db := importOpen(t, goDir)
	session := calDAVExchange{ctx: t.Context(), db: db, root: openFolderTestRoot(t, goDir), address: address, user: "user", password: "secret", now: time.Now()}
	requests := filepath.Join(dir, ".requests")
	resetRequests := func() {
		t.Helper()
		if err := os.WriteFile(requests, nil, 0600); err != nil {
			t.Fatal(err)
		}
	}
	resetRequests()
	wrong := session
	wrong.address = strings.TrimSuffix(address, "/") + "-other/"
	if _, err := wrong.run(); err == nil || len(folderTestRead(t, requests)) != 0 {
		t.Fatalf("exchange contacted a collection other than the configured one: %v", err)
	}
	const goTitle = "Правка Go & <проверка>"
	if err := renameTask(t.Context(), db, id, goTitle, session.now); err != nil {
		t.Fatal(err)
	}
	href := syncMergeText(t, db, `SELECT href FROM caldav_items WHERE uid=?`, id)
	wire := folderTestRead(t, filepath.Join(dir, strings.TrimPrefix(href, "/")))
	if !strings.Contains(string(wire), "DESCRIPTION:Правка из Rust") {
		t.Fatal("Rust did not put its note into the VTODO before Go started")
	}
	const lateNote = "Правка после листинга"
	raced := strings.Replace(string(wire), "DESCRIPTION:Правка из Rust\r\n",
		"DESCRIPTION:"+lateNote+"\r\nX-OTHER:Keep this value\r\n", 1)
	if raced == string(wire) {
		t.Fatal("could not inject the foreign edit")
	}
	if err := os.WriteFile(filepath.Join(dir, ".race"), []byte(strings.TrimPrefix(href, "/")+"\n"+raced), 0600); err != nil {
		t.Fatal(err)
	}
	report, err := session.run()
	if err != nil || report.Pulled == 0 || report.Pushed != 1 {
		t.Fatalf("CalDAV exchange: %+v, %v", report, err)
	}
	if got := strings.Count(string(folderTestRead(t, requests)), "PUT "+href+"\n"); got != 2 {
		t.Fatalf("expected a conditional PUT and exactly one retry after 412, got %d", got)
	}
	if got := syncMergeText(t, db, `SELECT title || ':' || notes FROM tasks WHERE id=?`, id); got != goTitle+":"+lateNote {
		t.Fatalf("Go lost one of the concurrent edits: %q", got)
	}
	if got := syncMergeText(t, db, `SELECT title FROM tasks WHERE id=?`, other); got != "Создано в Rust" {
		t.Fatalf("Go did not import the VTODO created in Rust: %q", got)
	}
	digest := syncMergeText(t, db, `SELECT sha256 FROM attachments WHERE id=?`, attachment)
	if got := string(folderTestRead(t, filepath.Join(goDir, "blobs", digest))); got != inline {
		t.Fatalf("Go inherited the attachment record but not its bytes: %q", got)
	}
	rendered := folderTestRead(t, filepath.Join(dir, strings.TrimPrefix(href, "/")))
	if !strings.Contains(string(rendered), "X-OTHER:Keep this value") {
		t.Fatal("Go removed the foreign property on retry")
	}
	parsed, err := caldav.ParseCalendar(string(rendered))
	if err != nil {
		t.Fatal(err)
	}
	if task := caldav.ReadTask(parsed, time.UTC); task == nil || task.State == nil {
		t.Fatalf("Go did not preserve the private state in the VTODO: %v", err)
	}
	rust(rustDir, "sync")
	if got := rust(rustDir, "list"); !strings.Contains(got, "inbox\t\t"+goTitle+"\n") {
		t.Fatalf("Rust did not apply Go's edit: %q", got)
	}
	if got := rust(rustDir, "note", id); got != `"`+lateNote+`"`+"\n" {
		t.Fatalf("Rust lost the concurrent foreign edit: %q", got)
	}

	resetRequests()
	session.now = session.now.Add(time.Hour)
	if report, err := session.run(); err != nil || report != (registerSyncReport{}) {
		t.Fatalf("Go second sync did not settle to a no-op: %+v, %v", report, err)
	}
	rust(rustDir, "sync")
	assertCalDAVReadOnly(t, requests)
	t.Log("Go and Rust made no HTTP writes after the ETag retry and convergence")

	tx, err := db.BeginTx(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	task, _, err := insertTask(t.Context(), tx, "Создано в Go", "inbox", taskPosition("", ""), "", nil, session.now)
	if err != nil {
		t.Fatal(err)
	}
	goFile := filepath.Join(t.TempDir(), "go-inline.txt")
	const goInline = "inline CalDAV attachment from Go\n"
	if err := os.WriteFile(goFile, []byte(goInline), 0600); err != nil {
		t.Fatal(err)
	}
	history := uploadHistory{mu: &sync.Mutex{}, record: func([]taskEdit) {}}
	if _, err := addAttachment(t.Context(), db, goDir, task.ID, "go-inline.txt", goFile, store.Limits{}, history); err != nil {
		t.Fatal(err)
	}
	if report, err := session.run(); err != nil || report != (registerSyncReport{Pushed: 1}) {
		t.Fatalf("publish a new Go VTODO: %+v, %v", report, err)
	}
	rust(rustDir, "sync")
	if got := rust(rustDir, "list"); !strings.Contains(got, "inbox\t\tСоздано в Go\n") {
		t.Fatalf("Rust did not import the VTODO created in Go: %q", got)
	}
	goDigest := syncMergeText(t, db, `SELECT sha256 FROM attachments WHERE task_id=?`, task.ID)
	if got := string(folderTestRead(t, filepath.Join(rustDir, "blobs", goDigest))); got != goInline {
		t.Fatalf("Rust did not read the Go attachment: %q", got)
	}
	newHref := syncMergeText(t, db, `SELECT href FROM caldav_items WHERE uid=?`, task.ID)
	if err := os.Remove(filepath.Join(dir, strings.TrimPrefix(newHref, "/"))); err != nil {
		t.Fatal(err)
	}
	if report, err := session.run(); err != nil || report != (registerSyncReport{Pulled: 1}) {
		t.Fatalf("receive a remote deletion: %+v, %v", report, err)
	}
	if got := syncMergeText(t, db, `SELECT title || ':' || deleted FROM tasks WHERE id=?`, task.ID); got != "Создано в Go:1" {
		t.Fatalf("deleting the remote VTODO did not leave the task in Trash: %q", got)
	}
}

func assertCalDAVReadOnly(t *testing.T, requests string) {
	t.Helper()
	for line := range strings.SplitSeq(string(folderTestRead(t, requests)), "\n") {
		if line != "" && !strings.HasPrefix(line, "PROPFIND ") && !strings.HasPrefix(line, "GET ") && !strings.HasPrefix(line, "REPORT ") {
			t.Fatalf("no-edit CalDAV sync wrote to the server: %s", line)
		}
	}
}
