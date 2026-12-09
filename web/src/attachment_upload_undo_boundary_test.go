package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

// The upload boundary tests below pin the three lock and session boundaries an
// upload crosses. Each one holds the upload still with a barrier and then looks
// at what another request can do, so the assertion does not depend on how fast
// the machine runs.

func awaitSignal(t *testing.T, signal <-chan struct{}, message string) {
	t.Helper()
	select {
	case <-signal:
	case <-time.After(5 * time.Second):
		t.Fatal(message)
	}
}

func awaitReply(t *testing.T, reply <-chan *httptest.ResponseRecorder, message string) *httptest.ResponseRecorder {
	t.Helper()
	select {
	case got := <-reply:
		return got
	case <-time.After(5 * time.Second):
		t.Fatal(message)
		return nil
	}
}

// uploadAsync is goUpload for a goroutine: it never fails the test from there.
func uploadAsync(web http.Handler, cookie *http.Cookie, task, name string, body *gateReader) *httptest.ResponseRecorder {
	r := httptest.NewRequest("POST", "/api/upload?task="+url.QueryEscape(task)+"&name="+url.QueryEscape(name), body)
	r.ContentLength = int64(len(body.data))
	r.AddCookie(cookie)
	r.Header.Set("X-Lists", "1")
	w := httptest.NewRecorder()
	web.ServeHTTP(w, r)
	return w
}

// TestUploadLoggedOutMidBodyCommitsNothing pins the session boundary: a logout
// that completes while the body is still arriving must leave no attachment, no
// blob, no staged file and no history for the dead session, and the upload must
// answer 401. Recording the entry anyway would create history no live session
// can ever reach.
func TestUploadLoggedOutMidBodyCommitsNothing(t *testing.T) {
	db, _, dir, task := taskStore(t)
	temp := t.TempDir()
	t.Setenv("TMPDIR", temp)
	web := webRoutes("test", db, dir, "fixture-only", false, fixtureLimits())
	cookie := loginUploadWeb(t, web)
	goCallPost(t, web, cookie, map[string]any{"op": "setNotes", "id": task, "value": "kept"}, 200)

	body := []byte(uploadPDF)
	gate := &gateReader{data: body, started: make(chan struct{}), release: make(chan struct{})}
	uploaded := make(chan *httptest.ResponseRecorder, 1)
	go func() { uploaded <- uploadAsync(web, cookie, task, "late.pdf", gate) }()
	awaitSignal(t, gate.started, "upload never read the body")

	// The body is held inside its first read, so the request is provably in
	// flight and past its own login check when the session ends.
	goLogout(t, web, cookie)
	close(gate.release)

	late := awaitReply(t, uploaded, "upload did not finish after the logout")
	if late.Code != http.StatusUnauthorized || !strings.Contains(late.Body.String(), "login required") {
		t.Fatalf("upload after logout: HTTP %d %s, want 401 login required", late.Code, late.Body.String())
	}
	if rows := attachmentRows(t, t.Context(), db, task); rows != 0 {
		t.Fatalf("upload after logout committed %d attachment rows", rows)
	}
	if files := blobFiles(t, dir); len(files) != 0 {
		t.Fatalf("upload after logout left blobs: %v", files)
	}
	if leftovers := uploadTempDirs(t, temp); len(leftovers) != 0 {
		t.Fatalf("upload after logout left temp dirs: %v", leftovers)
	}
	fresh := loginUploadWeb(t, web)
	if got := detailNotes(t, goTaskDetail(t, web, fresh, task)); got != "kept" {
		t.Fatalf("notes after the refused upload = %q, want the earlier edit intact", got)
	}
	if got := actionNumber(t, goCallPost(t, web, fresh, map[string]any{"op": "undo"}, 200)["changed"]); got != 0 {
		t.Fatalf("a new session undid %d actions, want 0", got)
	}
	goCallPost(t, web, cookie, map[string]any{"op": "undo"}, 401)
}

// TestUploadExpiredMidBodyCommitsNothing is the expiry half of the same
// boundary: the login's lifetime runs out while the body is held, and the
// upload must not commit work for a session that no longer exists.
func TestUploadExpiredMidBodyCommitsNothing(t *testing.T) {
	previous := sessionTTL
	sessionTTL = 300 * time.Millisecond
	t.Cleanup(func() { sessionTTL = previous })

	db, _, dir, task := taskStore(t)
	temp := t.TempDir()
	t.Setenv("TMPDIR", temp)
	web := webRoutes("test", db, dir, "fixture-only", false, fixtureLimits())
	cookie := loginUploadWeb(t, web)

	body := []byte(uploadPDF)
	gate := &gateReader{data: body, started: make(chan struct{}), release: make(chan struct{})}
	uploaded := make(chan *httptest.ResponseRecorder, 1)
	go func() { uploaded <- uploadAsync(web, cookie, task, "late.pdf", gate) }()
	awaitSignal(t, gate.started, "upload never read the body")

	// The session's deadline was set by the login; the upload is already in
	// flight, so waiting for the deadline here is waiting for the state under
	// test, not a guess at scheduling.
	<-time.After(sessionTTL + 100*time.Millisecond)
	close(gate.release)

	late := awaitReply(t, uploaded, "upload did not finish after the expiry")
	if late.Code != http.StatusUnauthorized || !strings.Contains(late.Body.String(), "login required") {
		t.Fatalf("upload after expiry: HTTP %d %s, want 401 login required", late.Code, late.Body.String())
	}
	if rows := attachmentRows(t, t.Context(), db, task); rows != 0 {
		t.Fatalf("upload after expiry committed %d attachment rows", rows)
	}
	if files := blobFiles(t, dir); len(files) != 0 {
		t.Fatalf("upload after expiry left blobs: %v", files)
	}
	goCallPost(t, web, cookie, map[string]any{"op": "undo"}, 401)
}

// verifyBlobGate is a request context that stops the first time an existing
// blob's verification consults it, and records whether the history lock was
// free at that moment. The upload is therefore provably inside the
// verification, without a sleep and without depending on how long the file
// takes to read.
type verifyBlobGate struct {
	context.Context
	mu      *sync.Mutex
	entered chan struct{}
	release chan struct{}
	once    sync.Once
	free    bool
}

func (g *verifyBlobGate) Err() error {
	if inExistingBlobVerification() {
		g.once.Do(func() {
			g.free = g.mu.TryLock()
			if g.free {
				g.mu.Unlock()
			}
			close(g.entered)
			<-g.release
		})
	}
	return nil
}

// inExistingBlobVerification reports whether the call comes from the code that
// reads the bytes of a digest name that is already there, so the gate fires in
// the verification and nowhere else.
func inExistingBlobVerification() bool {
	var pcs [32]uintptr
	n := runtime.Callers(1, pcs[:])
	frames := runtime.CallersFrames(pcs[:n])
	for {
		frame, more := frames.Next()
		if strings.HasSuffix(frame.Function, ".openVerifiedBlob") || strings.HasSuffix(frame.Function, ".verifyExistingBlob") {
			return true
		}
		if !more {
			return false
		}
	}
}

// TestExistingBlobVerificationRunsOutsideHistoryLock pins the lock scope: a
// digest that is already in the store is verified byte by byte before the
// session lock is taken, so the check cannot stall another session's undo,
// logout or upload for as long as the file is.
func TestExistingBlobVerificationRunsOutsideHistoryLock(t *testing.T) {
	db, _, dir, task := taskStore(t)
	body := []byte(uploadPDF)

	first := filepath.Join(t.TempDir(), "first")
	if err := os.WriteFile(first, body, 0o600); err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	added, err := addAttachment(t.Context(), db, dir, task, "first.pdf", first, fixtureLimits(), uploadHistory{
		mu:     &mu,
		record: func([]taskEdit) {},
	})
	if err != nil {
		t.Fatalf("first upload: %v", err)
	}
	if added.ID == "" {
		t.Fatal("first upload returned no attachment")
	}

	second := filepath.Join(t.TempDir(), "second")
	if err := os.WriteFile(second, body, 0o600); err != nil {
		t.Fatal(err)
	}
	gate := &verifyBlobGate{
		Context: context.Background(),
		mu:      &mu,
		entered: make(chan struct{}),
		release: make(chan struct{}),
	}
	recorded := make(chan []taskEdit, 1)
	done := make(chan error, 1)
	go func() {
		_, err := addAttachment(gate, db, dir, task, "second.pdf", second, fixtureLimits(), uploadHistory{
			mu:     &mu,
			record: func(edits []taskEdit) { recorded <- edits },
		})
		done <- err
	}()
	awaitSignal(t, gate.entered, "the existing blob was never verified")
	if !gate.free {
		t.Fatal("the history lock was held while the existing blob was verified")
	}
	close(gate.release)
	if err := <-done; err != nil {
		t.Fatalf("second upload: %v", err)
	}

	edits := <-recorded
	if len(edits) != 5 {
		t.Fatalf("upload recorded %d edits, want the five attachment registers", len(edits))
	}
	fields := make(map[string]bool, len(edits))
	deleted := 0
	for _, edit := range edits {
		fields[edit.field] = true
		if !edit.keepOnUndo {
			t.Fatalf("upload edit %q would restore registers on undo", edit.field)
		}
		if edit.deleteOnUndo {
			deleted++
			if edit.field != "task" {
				t.Fatalf("undo tombstones %q, want the task register", edit.field)
			}
		}
	}
	for _, field := range []string{"task", "name", "mime", "size", "sha256"} {
		if !fields[field] {
			t.Fatalf("upload recorded no %q register: %v", field, fields)
		}
	}
	if deleted != 1 {
		t.Fatalf("upload recorded %d tombstoning registers, want one", deleted)
	}
	if rows := attachmentRows(t, t.Context(), db, task); rows != 2 {
		t.Fatalf("deduplicated uploads left %d attachment rows, want 2", rows)
	}
	if files := blobFiles(t, dir); len(files) != 1 {
		t.Fatalf("deduplicated uploads left blobs %v, want one shared blob", files)
	}
}

// blockingReplyWriter is a response whose body write waits until the test
// releases it: a client that stops reading, held still in the handler.
type blockingReplyWriter struct {
	header  http.Header
	entered chan struct{}
	release chan struct{}
	once    sync.Once
	body    bytes.Buffer
}

func (b *blockingReplyWriter) Header() http.Header { return b.header }

func (b *blockingReplyWriter) WriteHeader(int) {}

func (b *blockingReplyWriter) Write(chunk []byte) (int, error) {
	b.once.Do(func() {
		close(b.entered)
		<-b.release
	})
	return b.body.Write(chunk)
}

// TestCallWritesReplyOutsideSessionLock pins the reply boundary: while an undo
// is stuck writing its response, another request of the same session must still
// reach the store, and the upload it makes must be the next thing the session
// undoes. Holding the shared lock across the socket write would block both.
func TestCallWritesReplyOutsideSessionLock(t *testing.T) {
	db, _, dir, task := taskStore(t)
	t.Setenv("TMPDIR", t.TempDir())
	web := webRoutes("test", db, dir, "fixture-only", false, fixtureLimits())
	cookie := loginUploadWeb(t, web)
	goCallPost(t, web, cookie, map[string]any{"op": "setNotes", "id": task, "value": "before"}, 200)

	writer := &blockingReplyWriter{header: make(http.Header), entered: make(chan struct{}), release: make(chan struct{})}
	var releaseOnce sync.Once
	release := func() { releaseOnce.Do(func() { close(writer.release) }) }
	t.Cleanup(release)

	call := make(chan struct{}, 1)
	go func() {
		payload, _ := json.Marshal(map[string]any{"op": "undo"})
		r := httptest.NewRequest("POST", "/api/call", bytes.NewReader(payload))
		r.AddCookie(cookie)
		r.Header.Set("X-Lists", "1")
		web.ServeHTTP(writer, r)
		call <- struct{}{}
	}()
	awaitSignal(t, writer.entered, "the undo never wrote its reply")

	body := []byte(uploadPDF)
	uploaded := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		uploaded <- goUpload(t, web, cookie, task, "during-reply.pdf", bytes.NewReader(body), int64(len(body)))
	}()
	upload := awaitReply(t, uploaded, "an upload blocked while another request wrote its reply")
	if upload.Code != http.StatusOK {
		t.Fatalf("upload during a stuck reply: HTTP %d %s", upload.Code, upload.Body.String())
	}
	release()
	awaitSignal(t, call, "the undo did not finish after its reply was released")

	var reply map[string]any
	if err := json.Unmarshal(writer.body.Bytes(), &reply); err != nil {
		t.Fatalf("undo reply %q: %v", writer.body.String(), err)
	}
	if got := actionNumber(t, reply["changed"]); got != 1 {
		t.Fatalf("undo of the notes edit changed %d, want 1", got)
	}
	if got := detailNotes(t, goTaskDetail(t, web, cookie, task)); got != "" {
		t.Fatalf("notes after the undo = %q, want empty", got)
	}

	// The upload committed after the undo consumed its entry, so it is now the
	// next action of the session: in-session order survived the reply write.
	if got := actionNumber(t, goCallPost(t, web, cookie, map[string]any{"op": "undo"}, 200)["changed"]); got != 1 {
		t.Fatalf("undo of the upload changed %d, want 1", got)
	}
	if ids := detailAttachmentIDs(t, goTaskDetail(t, web, cookie, task)); len(ids) != 0 {
		t.Fatalf("upload still listed after its undo: %v", ids)
	}
}
