package main

import (
	"bytes"
	"database/sql"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync"
	"testing"
	"time"
)

// The deadline setters are driven through this writer instead of a socket, so
// a failing setup can be injected deterministically. The upload must not read
// the body or publish anything after such a failure; http.ErrNotSupported is
// the separate answer of a writer that cannot control deadlines at all.
var (
	errReadDeadline  = errors.New("injected read deadline failure")
	errWriteDeadline = errors.New("injected write deadline failure")
)

type deadlineWriter struct {
	*httptest.ResponseRecorder
	readErrs   []error
	writeErrs  []error
	readCalls  int
	writeCalls int
}

func (w *deadlineWriter) SetReadDeadline(time.Time) error {
	call := w.readCalls
	w.readCalls++
	if call < len(w.readErrs) {
		return w.readErrs[call]
	}
	return nil
}

func (w *deadlineWriter) SetWriteDeadline(time.Time) error {
	call := w.writeCalls
	w.writeCalls++
	if call < len(w.writeErrs) {
		return w.writeErrs[call]
	}
	return nil
}

// unsupportedDeadlineWriter is the existing test writer's answer: it has no
// deadline to re-arm, so both setters report http.ErrNotSupported.
type unsupportedDeadlineWriter struct{ *httptest.ResponseRecorder }

func (w *unsupportedDeadlineWriter) SetReadDeadline(time.Time) error {
	return http.ErrNotSupported
}

func (w *unsupportedDeadlineWriter) SetWriteDeadline(time.Time) error {
	return http.ErrNotSupported
}

// deadlineBody records whether the upload read past the point it was allowed
// to. A second read after a failed setter is the bug this file reproduces.
type deadlineBody struct {
	data     []byte
	offset   int
	read     int
	allowed  int
	overRead bool
}

func (b *deadlineBody) Read(p []byte) (int, error) {
	if b.read >= b.allowed {
		b.overRead = true
		return 0, io.EOF
	}
	b.read++
	if b.offset >= len(b.data) {
		return 0, io.EOF
	}
	n := copy(p, b.data[b.offset:])
	b.offset += n
	return n, nil
}

func deadlineUploadFixture(t *testing.T) (db *sql.DB, dir, task, tmp string) {
	t.Helper()
	dir, task = pinnedLimitFixture(t)
	db, err := openExistingStore(t.Context(), dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	tmp = t.TempDir()
	t.Setenv("TMPDIR", tmp)
	return db, dir, task, tmp
}

func uploadWithWriter(t *testing.T, w http.ResponseWriter, db *sql.DB, dir, task string, body io.Reader, length int64, recorded *int) {
	t.Helper()
	r := httptest.NewRequest("POST", "/api/upload?task="+url.QueryEscape(task)+"&name=file.bin", body)
	r.ContentLength = length
	serveUpload(w, r, db, dir, fixtureLimits(), uploadHistory{
		mu:     &sync.Mutex{},
		record: func([]taskEdit) { *recorded = *recorded + 1 },
	})
}

func requireUploadStoredNothing(t *testing.T, db *sql.DB, dir, tmp, task string, recorded int) {
	t.Helper()
	if recorded != 0 {
		t.Fatalf("failed upload recorded %d undo entries, want none", recorded)
	}
	if files := blobFiles(t, dir); len(files) != 0 {
		t.Fatalf("failed upload left blobs: %v", files)
	}
	if rows := attachmentRows(t, t.Context(), db, task); rows != 0 {
		t.Fatalf("failed upload left %d attachment rows", rows)
	}
	if left := uploadTempDirs(t, tmp); len(left) != 0 {
		t.Fatalf("failed upload left temporary directories: %v", left)
	}
}

// TestUploadReadDeadlineFailureStopsBeforeNextRead injects a real setter error
// on the second read deadline. The first piece was read; the next piece must
// not be, and the failed upload must leave no blob, row, history or temp dir.
func TestUploadReadDeadlineFailureStopsBeforeNextRead(t *testing.T) {
	db, dir, task, tmp := deadlineUploadFixture(t)
	body := &deadlineBody{data: bytes.Repeat([]byte("r"), 96*1024), allowed: 1}
	w := &deadlineWriter{
		ResponseRecorder: httptest.NewRecorder(),
		readErrs:         []error{nil, errReadDeadline},
	}
	recorded := 0
	uploadWithWriter(t, w, db, dir, task, body, int64(len(body.data)), &recorded)

	if body.overRead {
		t.Fatal("upload read the body after the read deadline could not be set")
	}
	if body.read != 1 {
		t.Fatalf("body was read %d times, want 1 before the failed setter", body.read)
	}
	if w.readCalls != 2 {
		t.Fatalf("read deadline setters called %d times, want 2", w.readCalls)
	}
	if w.Code != http.StatusInternalServerError {
		t.Fatalf("failed read deadline: HTTP %d %s, want 500", w.Code, w.Body.String())
	}
	requireUploadStoredNothing(t, db, dir, tmp, task, recorded)
}

// TestUploadWriteDeadlineFailureStopsBeforePublication injects a real setter
// error on the write deadline. Before the body it must read nothing; after a
// complete body it must not start publication. Either way no blob, row,
// history or temp dir remains.
func TestUploadWriteDeadlineFailureStopsBeforePublication(t *testing.T) {
	cases := []struct {
		name      string
		writeErrs []error
		wantCalls int
		wantReads int
	}{
		{name: "before body", writeErrs: []error{errWriteDeadline}, wantCalls: 1, wantReads: 0},
		{name: "before publication", writeErrs: []error{nil, errWriteDeadline}, wantCalls: 2, wantReads: 2},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			db, dir, task, tmp := deadlineUploadFixture(t)
			body := &deadlineBody{data: []byte("%PDF-1.4\nfixture body\n"), allowed: 100}
			w := &deadlineWriter{
				ResponseRecorder: httptest.NewRecorder(),
				writeErrs:        tc.writeErrs,
			}
			recorded := 0
			uploadWithWriter(t, w, db, dir, task, body, int64(len(body.data)), &recorded)

			if body.overRead {
				t.Fatalf("body read stopped early: read %d times", body.read)
			}
			if body.read != tc.wantReads {
				t.Fatalf("body read %d times, want %d", body.read, tc.wantReads)
			}
			if w.writeCalls != tc.wantCalls {
				t.Fatalf("write deadline setters called %d times, want %d", w.writeCalls, tc.wantCalls)
			}
			if w.Code != http.StatusInternalServerError {
				t.Fatalf("failed write deadline: HTTP %d %s, want 500", w.Code, w.Body.String())
			}
			requireUploadStoredNothing(t, db, dir, tmp, task, recorded)
		})
	}
}

// TestUploadWriteDeadlineFailureAfterCommitKeepsUpload injects the error on
// the reply's re-arm, after addAttachment committed. The upload already
// happened, so the reply must stay a success and the blob, row and undo entry
// must not be withdrawn or reported missing.
func TestUploadWriteDeadlineFailureAfterCommitKeepsUpload(t *testing.T) {
	db, dir, task, tmp := deadlineUploadFixture(t)
	data := []byte("%PDF-1.4\ncommitted body\n")
	body := &deadlineBody{data: data, allowed: 100}
	w := &deadlineWriter{
		ResponseRecorder: httptest.NewRecorder(),
		writeErrs:        []error{nil, nil, errWriteDeadline},
	}
	recorded := 0
	uploadWithWriter(t, w, db, dir, task, body, int64(len(data)), &recorded)

	if w.writeCalls != 3 {
		t.Fatalf("write deadline setters called %d times, want 3", w.writeCalls)
	}
	if w.Code != http.StatusOK {
		t.Fatalf("committed upload: HTTP %d %s, want 200", w.Code, w.Body.String())
	}
	if recorded != 1 {
		t.Fatalf("committed upload recorded %d undo entries, want 1", recorded)
	}
	if files := blobFiles(t, dir); len(files) != 1 {
		t.Fatalf("committed upload left %d blobs, want 1: %v", len(files), files)
	}
	if rows := attachmentRows(t, t.Context(), db, task); rows != 1 {
		t.Fatalf("committed upload left %d attachment rows, want 1", rows)
	}
	if left := uploadTempDirs(t, tmp); len(left) != 0 {
		t.Fatalf("committed upload left temporary directories: %v", left)
	}
}

// TestUploadDeadlineUnsupportedStillUploads keeps a writer that answers
// http.ErrNotSupported working: that is not a setup error, and the connection
// keeps the bound it already had.
func TestUploadDeadlineUnsupportedStillUploads(t *testing.T) {
	db, dir, task, tmp := deadlineUploadFixture(t)
	data := []byte("%PDF-1.4\nunsupported writer\n")
	w := &unsupportedDeadlineWriter{ResponseRecorder: httptest.NewRecorder()}
	recorded := 0
	uploadWithWriter(t, w, db, dir, task, bytes.NewReader(data), int64(len(data)), &recorded)

	if w.Code != http.StatusOK {
		t.Fatalf("unsupported deadlines: HTTP %d %s, want 200", w.Code, w.Body.String())
	}
	if recorded != 1 {
		t.Fatalf("unsupported deadlines recorded %d undo entries, want 1", recorded)
	}
	if files := blobFiles(t, dir); len(files) != 1 {
		t.Fatalf("unsupported deadlines left %d blobs, want 1: %v", len(files), files)
	}
	if left := uploadTempDirs(t, tmp); len(left) != 0 {
		t.Fatalf("unsupported deadlines left temporary directories: %v", left)
	}
}

// TestUploadDeadlinesRearmWithSupportedWriter covers the working path: a
// writer that does support deadlines gets one read re-arm per piece and a
// write re-arm before the body, before publication and before the reply.
func TestUploadDeadlinesRearmWithSupportedWriter(t *testing.T) {
	db, dir, task, _ := deadlineUploadFixture(t)
	data := []byte("%PDF-1.4\nsupported writer\n")
	w := &deadlineWriter{ResponseRecorder: httptest.NewRecorder()}
	recorded := 0
	uploadWithWriter(t, w, db, dir, task, bytes.NewReader(data), int64(len(data)), &recorded)

	if w.Code != http.StatusOK {
		t.Fatalf("supported deadlines: HTTP %d %s, want 200", w.Code, w.Body.String())
	}
	if w.readCalls < 1 {
		t.Fatalf("read deadline setters called %d times, want at least 1", w.readCalls)
	}
	if w.writeCalls != 3 {
		t.Fatalf("write deadline setters called %d times, want 3", w.writeCalls)
	}
	if recorded != 1 {
		t.Fatalf("supported deadlines recorded %d undo entries, want 1", recorded)
	}
}
