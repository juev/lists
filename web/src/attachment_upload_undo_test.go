package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

// goCallPost runs one authenticated /api/call action on the Go handler.
func goCallPost(t *testing.T, web http.Handler, cookie *http.Cookie, action map[string]any, want int) map[string]any {
	t.Helper()
	body, err := json.Marshal(action)
	if err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequest("POST", "/api/call", bytes.NewReader(body))
	r.AddCookie(cookie)
	r.Header.Set("X-Lists", "1")
	w := httptest.NewRecorder()
	web.ServeHTTP(w, r)
	if w.Code != want {
		t.Fatalf("Go %v: HTTP %d, want %d: %s", action["op"], w.Code, want, w.Body.String())
	}
	if want != 200 {
		return nil
	}
	return decodeJSON(t, w.Body)
}

func goLogout(t *testing.T, web http.Handler, cookie *http.Cookie) {
	t.Helper()
	r := httptest.NewRequest("POST", "/api/logout", nil)
	r.AddCookie(cookie)
	r.Header.Set("X-Lists", "1")
	w := httptest.NewRecorder()
	web.ServeHTTP(w, r)
	if w.Code != 200 {
		t.Fatalf("Go logout: HTTP %d %s", w.Code, w.Body.String())
	}
}

func goTaskDetail(t *testing.T, web http.Handler, cookie *http.Cookie, task string) map[string]any {
	t.Helper()
	r := httptest.NewRequest("GET", "/api/task?id="+url.QueryEscape(task), nil)
	r.AddCookie(cookie)
	w := httptest.NewRecorder()
	web.ServeHTTP(w, r)
	if w.Code != 200 {
		t.Fatalf("Go detail %s: HTTP %d %s", task, w.Code, w.Body.String())
	}
	return decodeJSON(t, w.Body)
}

func taskJSON(detail map[string]any) map[string]any {
	task, _ := detail["task"].(map[string]any)
	return task
}

func detailNotes(t *testing.T, detail map[string]any) string {
	t.Helper()
	task := taskJSON(detail)
	if task == nil {
		t.Fatalf("detail has no task: %#v", detail)
	}
	notes, _ := task["notes"].(string)
	return notes
}

func detailAttachmentIDs(t *testing.T, detail map[string]any) []string {
	t.Helper()
	raw, _ := detail["attachments"].([]any)
	ids := make([]string, 0, len(raw))
	for _, item := range raw {
		file, _ := item.(map[string]any)
		id, _ := file["id"].(string)
		ids = append(ids, id)
	}
	return ids
}

func rustDetail(t *testing.T, ctx context.Context, base, task string) map[string]any {
	t.Helper()
	req, err := http.NewRequestWithContext(ctx, "GET", base+"/api/task?id="+url.QueryEscape(task), nil)
	if err != nil {
		t.Fatal(err)
	}
	client := &http.Client{Transport: &http.Transport{}}
	defer client.CloseIdleConnections()
	res, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		t.Fatalf("Rust detail %s: %s", task, res.Status)
	}
	return decodeJSON(t, res.Body)
}

func actionNumber(t *testing.T, value any) int {
	t.Helper()
	switch number := value.(type) {
	case json.Number:
		n, err := number.Int64()
		if err != nil {
			t.Fatalf("number %v: %v", number, err)
		}
		return int(n)
	case float64:
		return int(number)
	}
	t.Fatalf("not a number: %#v", value)
	return 0
}

func rustUndo(t *testing.T, ctx context.Context, base string, want int) {
	t.Helper()
	changed := callRustUpload(t, ctx, base, map[string]any{"op": "undo"})["changed"]
	if got := actionNumber(t, changed); got != want {
		t.Fatalf("Rust undo changed = %d, want %d", got, want)
	}
}

func rustNotes(t *testing.T, ctx context.Context, base, task string) string {
	t.Helper()
	return detailNotes(t, rustDetail(t, ctx, base, task))
}

func assertBlobBytes(t *testing.T, dir string, body []byte) {
	t.Helper()
	sum := sha256.Sum256(body)
	digest := hex.EncodeToString(sum[:])
	data, err := os.ReadFile(filepath.Join(dir, "blobs", digest))
	if err != nil {
		t.Fatalf("blob %s: %v", digest, err)
	}
	if !bytes.Equal(data, body) {
		t.Fatalf("blob %s changed: %q", digest, data)
	}
}

// TestAttachmentUploadUndoMatchesRustAndKeepsBlob drives the upload through the
// real Go handler and the Rust oracle on distinct stores: an unrelated notes
// edit, two uploads of the same bytes to different tasks, then one undo at a
// time. Each undo must take back exactly one action, the shared blob must stay
// while any attachment row names it, and the preceding edit must survive the
// upload's undo.
func TestAttachmentUploadUndoMatchesRustAndKeepsBlob(t *testing.T) {
	db, cli, dir, task := taskStore(t)
	second := seedUploadTask(t, cli, dir, "Go second target")
	t.Setenv("TMPDIR", t.TempDir())

	rustDir := t.TempDir()
	rustTask := seedUploadTask(t, cli, rustDir, "Rust undo target")
	rustSecond := seedUploadTask(t, cli, rustDir, "Rust undo second")

	web := webRoutes("test", db, dir, "fixture-only", false, fixtureLimits())
	cookie := loginUploadWeb(t, web)
	ctx, base := rustTaskServer(t, rustDir)
	body := []byte(uploadPDF)

	// The text edit is the action under the uploads: the first undo must leave
	// it in place, the third must take it back.
	goCallPost(t, web, cookie, map[string]any{"op": "setNotes", "id": task, "value": "before upload"}, 200)
	callRustUpload(t, ctx, base, map[string]any{"op": "setNotes", "id": rustTask, "value": "before upload"})
	if got := detailNotes(t, goTaskDetail(t, web, cookie, task)); got != "before upload" {
		t.Fatalf("Go notes before upload = %q", got)
	}
	if got := rustNotes(t, ctx, base, rustTask); got != "before upload" {
		t.Fatalf("Rust notes before upload = %q", got)
	}

	first := goUpload(t, web, cookie, task, "first.pdf", bytes.NewReader(body), int64(len(body)))
	if first.Code != 200 {
		t.Fatalf("Go first upload: HTTP %d %s", first.Code, first.Body.String())
	}
	firstID, _ := decodeJSON(t, first.Body)["id"].(string)
	dup := goUpload(t, web, cookie, second, "copy.pdf", bytes.NewReader(body), int64(len(body)))
	if dup.Code != 200 {
		t.Fatalf("Go duplicate-digest upload: HTTP %d %s", dup.Code, dup.Body.String())
	}
	dupID, _ := decodeJSON(t, dup.Body)["id"].(string)
	if status, want := rustUpload(t, ctx, base, rustTask, "first.pdf", body); status != 200 {
		t.Fatalf("Rust first upload: HTTP %d", status)
	} else if want["present"] != true {
		t.Fatalf("Rust first upload = %#v", want)
	}
	if status, _ := rustUpload(t, ctx, base, rustSecond, "copy.pdf", body); status != 200 {
		t.Fatalf("Rust duplicate-digest upload: HTTP %d", status)
	}
	// One blob backs both Go rows and one backs both Rust rows.
	if files := blobFiles(t, dir); len(files) != 1 {
		t.Fatalf("Go blobs = %v, want one shared blob", files)
	}
	if files := blobFiles(t, rustDir); len(files) != 1 {
		t.Fatalf("Rust blobs = %v, want one shared blob", files)
	}

	// Undo one: the last upload only, on the Go side and on the oracle.
	if got := actionNumber(t, goCallPost(t, web, cookie, map[string]any{"op": "undo"}, 200)["changed"]); got != 1 {
		t.Fatalf("Go first undo changed = %d, want 1", got)
	}
	if ids := detailAttachmentIDs(t, goTaskDetail(t, web, cookie, second)); len(ids) != 0 {
		t.Fatalf("Go second task still lists %v after the upload undo", ids)
	}
	if ids := detailAttachmentIDs(t, goTaskDetail(t, web, cookie, task)); len(ids) != 1 || ids[0] != firstID {
		t.Fatalf("Go first task attachments = %v, want the earlier upload %s", ids, firstID)
	}
	if got := detailNotes(t, goTaskDetail(t, web, cookie, task)); got != "before upload" {
		t.Fatalf("Go undo of the upload took back the notes edit: %q", got)
	}
	assertBlobBytes(t, dir, body)
	rustUndo(t, ctx, base, 1)
	if ids := detailAttachmentIDs(t, rustDetail(t, ctx, base, rustSecond)); len(ids) != 0 {
		t.Fatalf("Rust second task still lists %v after the upload undo", ids)
	}
	if got := rustNotes(t, ctx, base, rustTask); got != "before upload" {
		t.Fatalf("Rust undo of the upload took back the notes edit: %q", got)
	}
	assertBlobBytes(t, rustDir, body)

	// Undo two: the earlier upload, while the notes edit still stands. The
	// blob outlives the last row that named it, as in Rust.
	if got := actionNumber(t, goCallPost(t, web, cookie, map[string]any{"op": "undo"}, 200)["changed"]); got != 1 {
		t.Fatalf("Go second undo changed = %d, want 1", got)
	}
	if ids := detailAttachmentIDs(t, goTaskDetail(t, web, cookie, task)); len(ids) != 0 {
		t.Fatalf("Go first task still lists %v after its upload undo", ids)
	}
	if got := detailNotes(t, goTaskDetail(t, web, cookie, task)); got != "before upload" {
		t.Fatalf("Go second undo took back the notes edit: %q", got)
	}
	assertBlobBytes(t, dir, body)
	rustUndo(t, ctx, base, 1)
	if got := rustNotes(t, ctx, base, rustTask); got != "before upload" {
		t.Fatalf("Rust second undo took back the notes edit: %q", got)
	}
	assertBlobBytes(t, rustDir, body)

	// Undo three: the unrelated edit, exactly as before the sequence.
	if got := actionNumber(t, goCallPost(t, web, cookie, map[string]any{"op": "undo"}, 200)["changed"]); got != 1 {
		t.Fatalf("Go third undo changed = %d, want 1", got)
	}
	if got := detailNotes(t, goTaskDetail(t, web, cookie, task)); got != "" {
		t.Fatalf("Go notes after undoing the edit = %q, want empty", got)
	}
	rustUndo(t, ctx, base, 1)
	if got := rustNotes(t, ctx, base, rustTask); got != "" {
		t.Fatalf("Rust notes after undoing the edit = %q, want empty", got)
	}

	// Both rows are tombstones that still name the shared blob, and both files
	// are still there with the exact bytes.
	var deleted int
	if err := db.QueryRowContext(t.Context(), `SELECT count(*) FROM attachments WHERE id IN (?,?) AND deleted=1`, firstID, dupID).Scan(&deleted); err != nil {
		t.Fatal(err)
	}
	if deleted != 2 {
		t.Fatalf("Go attachment tombstones = %d, want 2", deleted)
	}
	assertBlobBytes(t, dir, body)
	assertBlobBytes(t, rustDir, body)
}

// TestAttachmentUploadUndoIsPerSessionAndStaleSessionRefused pins the history
// key: an upload is visible in its own session only. Another session's undo
// consumes nothing, and a logged-out session is refused without taking the
// upload back.
func TestAttachmentUploadUndoIsPerSessionAndStaleSessionRefused(t *testing.T) {
	db, _, dir, task := taskStore(t)
	t.Setenv("TMPDIR", t.TempDir())
	web := webRoutes("test", db, dir, "fixture-only", false, fixtureLimits())
	owner := loginUploadWeb(t, web)
	other := loginUploadWeb(t, web)
	if owner.Value == other.Value {
		t.Fatal("logins returned the same session")
	}
	body := []byte(uploadPDF)

	upload := goUpload(t, web, owner, task, "owned.pdf", bytes.NewReader(body), int64(len(body)))
	if upload.Code != 200 {
		t.Fatalf("Go owner upload: HTTP %d %s", upload.Code, upload.Body.String())
	}
	id, _ := decodeJSON(t, upload.Body)["id"].(string)

	if got := actionNumber(t, goCallPost(t, web, other, map[string]any{"op": "undo"}, 200)["changed"]); got != 0 {
		t.Fatalf("other session undo changed = %d, want 0", got)
	}
	if ids := detailAttachmentIDs(t, goTaskDetail(t, web, other, task)); len(ids) != 1 || ids[0] != id {
		t.Fatalf("other session's undo touched the upload: %v", ids)
	}
	if got := actionNumber(t, goCallPost(t, web, owner, map[string]any{"op": "undo"}, 200)["changed"]); got != 1 {
		t.Fatalf("owner undo after other session changed = %d, want 1", got)
	}
	if ids := detailAttachmentIDs(t, goTaskDetail(t, web, owner, task)); len(ids) != 0 {
		t.Fatalf("owner upload still listed after its undo: %v", ids)
	}
	assertBlobBytes(t, dir, body)

	// A fresh upload from a session that logs out is not taken back by the
	// stale cookie: /api/call refuses it and the attachment stays visible.
	second := goUpload(t, web, owner, task, "stale.pdf", bytes.NewReader(body), int64(len(body)))
	if second.Code != 200 {
		t.Fatalf("Go stale-session upload: HTTP %d %s", second.Code, second.Body.String())
	}
	secondID, _ := decodeJSON(t, second.Body)["id"].(string)
	goLogout(t, web, owner)
	goCallPost(t, web, owner, map[string]any{"op": "undo"}, 401)
	if ids := detailAttachmentIDs(t, goTaskDetail(t, web, other, task)); len(ids) != 1 || ids[0] != secondID {
		t.Fatalf("stale-session undo changed the upload: %v", ids)
	}
}

// TestFailedAttachmentUploadConsumesNoUndo shows a refused upload leaves the
// history as it was: the next undo takes back the preceding edit, not a
// missing upload entry. The Rust oracle does the same on its own store.
func TestFailedAttachmentUploadConsumesNoUndo(t *testing.T) {
	db, cli, dir, task := taskStore(t)
	t.Setenv("TMPDIR", t.TempDir())
	rustDir := t.TempDir()
	rustTask := seedUploadTask(t, cli, rustDir, "Rust failed target")

	web := webRoutes("test", db, dir, "fixture-only", false, fixtureLimits())
	cookie := loginUploadWeb(t, web)
	ctx, base := rustTaskServer(t, rustDir)

	goCallPost(t, web, cookie, map[string]any{"op": "setNotes", "id": task, "value": "kept"}, 200)
	callRustUpload(t, ctx, base, map[string]any{"op": "setNotes", "id": rustTask, "value": "kept"})

	failed := goUpload(t, web, cookie, "no-such-task", "gone.pdf", bytes.NewReader([]byte(uploadPDF)), int64(len(uploadPDF)))
	if failed.Code != 404 {
		t.Fatalf("Go refused upload: HTTP %d %s", failed.Code, failed.Body.String())
	}
	if status, _ := rustUpload(t, ctx, base, "no-such-task", "gone.pdf", []byte(uploadPDF)); status != 404 {
		t.Fatalf("Rust refused upload: HTTP %d", status)
	}

	if got := actionNumber(t, goCallPost(t, web, cookie, map[string]any{"op": "undo"}, 200)["changed"]); got != 1 {
		t.Fatalf("Go undo after failed upload changed = %d, want 1 (the notes edit)", got)
	}
	if got := detailNotes(t, goTaskDetail(t, web, cookie, task)); got != "" {
		t.Fatalf("Go undo after failed upload left notes %q", got)
	}
	rustUndo(t, ctx, base, 1)
	if got := rustNotes(t, ctx, base, rustTask); got != "" {
		t.Fatalf("Rust undo after failed upload left notes %q", got)
	}
	if rows := attachmentRows(t, t.Context(), db, task); rows != 0 {
		t.Fatalf("failed upload left %d Go attachment rows", rows)
	}

	// A failure inside the register transaction, after the bytes were staged,
	// must also leave the history untouched: the undo still takes back the
	// edit that preceded it.
	goCallPost(t, web, cookie, map[string]any{"op": "setNotes", "id": task, "value": "kept again"}, 200)
	if _, err := db.ExecContext(t.Context(), `CREATE TRIGGER fail_undo_upload BEFORE INSERT ON fields
		WHEN NEW.kind='attachment' BEGIN SELECT RAISE(ABORT, 'injected attachment failure'); END`); err != nil {
		t.Fatal(err)
	}
	broken := goUpload(t, web, cookie, task, "broken.pdf", bytes.NewReader([]byte(uploadPDF)), int64(len(uploadPDF)))
	if broken.Code != 500 {
		t.Fatalf("Go upload with failing transaction: HTTP %d %s", broken.Code, broken.Body.String())
	}
	if rows := attachmentRows(t, t.Context(), db, task); rows != 0 {
		t.Fatalf("failed transaction left %d attachment rows", rows)
	}
	if got := actionNumber(t, goCallPost(t, web, cookie, map[string]any{"op": "undo"}, 200)["changed"]); got != 1 {
		t.Fatalf("Go undo after failed transaction changed = %d, want 1 (the notes edit)", got)
	}
	if got := detailNotes(t, goTaskDetail(t, web, cookie, task)); got != "" {
		t.Fatalf("Go undo after failed transaction left notes %q", got)
	}
}

// gateReader holds the first read of the request body until released, so the
// upload is provably still streaming while another /api/call runs.
type gateReader struct {
	data    []byte
	offset  int
	started chan struct{}
	release chan struct{}
	once    sync.Once
}

func (g *gateReader) Read(p []byte) (int, error) {
	g.once.Do(func() {
		close(g.started)
		<-g.release
	})
	if g.offset >= len(g.data) {
		return 0, io.EOF
	}
	n := copy(p, g.data[g.offset:])
	g.offset += n
	return n, nil
}

// TestUploadStreamsBodyOutsideHistoryLock pins the sequencing rule: the
// streamed body must not hold the session lock. Another call completes while
// the upload is blocked mid-body, so the upload is appended after it and one
// undo takes back the upload, leaving that call's edit for the next undo.
func TestUploadStreamsBodyOutsideHistoryLock(t *testing.T) {
	db, _, dir, task := taskStore(t)
	t.Setenv("TMPDIR", t.TempDir())
	web := webRoutes("test", db, dir, "fixture-only", false, fixtureLimits())
	cookie := loginUploadWeb(t, web)
	body := []byte(uploadPDF)

	gate := &gateReader{data: body, started: make(chan struct{}), release: make(chan struct{})}
	uploaded := make(chan int, 1)
	go func() {
		w := goUpload(t, web, cookie, task, "gated.pdf", gate, -1)
		uploaded <- w.Code
	}()
	select {
	case <-gate.started:
	case <-time.After(5 * time.Second):
		t.Fatal("upload never read the body")
	}

	// The upload is blocked inside its first body read; this call must not wait
	// for it. If the handler held the session lock across the body, it would.
	edited := make(chan int, 1)
	go func() {
		payload, _ := json.Marshal(map[string]any{"op": "setNotes", "id": task, "value": "while uploading"})
		r := httptest.NewRequest("POST", "/api/call", bytes.NewReader(payload))
		r.AddCookie(cookie)
		r.Header.Set("X-Lists", "1")
		w := httptest.NewRecorder()
		web.ServeHTTP(w, r)
		edited <- w.Code
	}()
	select {
	case code := <-edited:
		if code != 200 {
			t.Fatalf("edit during upload: HTTP %d", code)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("a call blocked while the upload streamed its body")
	}
	close(gate.release)
	select {
	case code := <-uploaded:
		if code != 200 {
			t.Fatalf("gated upload: HTTP %d", code)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("gated upload did not finish")
	}

	if got := detailNotes(t, goTaskDetail(t, web, cookie, task)); got != "while uploading" {
		t.Fatalf("notes after gated upload = %q", got)
	}
	if got := actionNumber(t, goCallPost(t, web, cookie, map[string]any{"op": "undo"}, 200)["changed"]); got != 1 {
		t.Fatalf("first undo changed = %d, want 1", got)
	}
	if ids := detailAttachmentIDs(t, goTaskDetail(t, web, cookie, task)); len(ids) != 0 {
		t.Fatalf("upload still listed after its undo: %v", ids)
	}
	if got := detailNotes(t, goTaskDetail(t, web, cookie, task)); got != "while uploading" {
		t.Fatalf("undo of the upload took back the concurrent edit: %q", got)
	}
	if got := actionNumber(t, goCallPost(t, web, cookie, map[string]any{"op": "undo"}, 200)["changed"]); got != 1 {
		t.Fatalf("second undo changed = %d, want 1", got)
	}
	if got := detailNotes(t, goTaskDetail(t, web, cookie, task)); got != "" {
		t.Fatalf("notes after undoing the concurrent edit = %q", got)
	}
}
