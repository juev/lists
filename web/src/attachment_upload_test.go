package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/juev/lists/web/internal/store"
)

const uploadPDF = "%PDF-1.4\nfixture attachment body\n"

func seedUploadTask(t *testing.T, cli, dir, title string) string {
	t.Helper()
	out, err := exec.CommandContext(t.Context(), cli, dir, "add", title).CombinedOutput()
	if err != nil {
		t.Fatalf("seed upload task: %v: %s", err, out)
	}
	return strings.TrimSpace(string(out))
}

func loginUploadWeb(t *testing.T, web http.Handler) *http.Cookie {
	t.Helper()
	w := httptest.NewRecorder()
	web.ServeHTTP(w, httptest.NewRequest("POST", "/api/login", strings.NewReader(`{"password":"fixture-only"}`)))
	res := w.Result()
	res.Body.Close()
	cookies := res.Cookies()
	if w.Code != 200 || len(cookies) != 1 {
		t.Fatalf("fixture login: HTTP %d, %d cookies", w.Code, len(cookies))
	}
	return cookies[0]
}

func goUpload(t *testing.T, web http.Handler, cookie *http.Cookie, task, name string, body io.Reader, length int64) *httptest.ResponseRecorder {
	t.Helper()
	r := httptest.NewRequest("POST", "/api/upload?task="+url.QueryEscape(task)+"&name="+url.QueryEscape(name), body)
	r.ContentLength = length
	r.AddCookie(cookie)
	r.Header.Set("X-Lists", "1")
	w := httptest.NewRecorder()
	web.ServeHTTP(w, r)
	return w
}

func decodeJSON(t *testing.T, body io.Reader) map[string]any {
	t.Helper()
	var value map[string]any
	decoder := json.NewDecoder(body)
	decoder.UseNumber()
	if err := decoder.Decode(&value); err != nil {
		t.Fatalf("decode JSON: %v", err)
	}
	return value
}

func rustUpload(t *testing.T, ctx context.Context, base, task, name string, data []byte) (int, map[string]any) {
	t.Helper()
	req, err := http.NewRequestWithContext(ctx, "POST", base+"/api/upload?task="+url.QueryEscape(task)+"&name="+url.QueryEscape(name), bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("X-Lists", "1")
	client := &http.Client{Transport: &http.Transport{}}
	defer client.CloseIdleConnections()
	res, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return res.StatusCode, nil
	}
	return res.StatusCode, decodeJSON(t, res.Body)
}

func rustAttachment(t *testing.T, ctx context.Context, base, task, id string) (map[string]any, []byte) {
	t.Helper()
	client := &http.Client{Transport: &http.Transport{}}
	defer client.CloseIdleConnections()
	req, err := http.NewRequestWithContext(ctx, "GET", base+"/api/task?id="+url.QueryEscape(task), nil)
	if err != nil {
		t.Fatal(err)
	}
	res, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	var detail map[string]any
	func() {
		defer res.Body.Close()
		if res.StatusCode != 200 {
			t.Fatalf("Rust detail: %s", res.Status)
		}
		detail = decodeJSON(t, res.Body)
	}()
	files, _ := detail["attachments"].([]any)
	var found map[string]any
	for _, raw := range files {
		file, _ := raw.(map[string]any)
		if file["id"] == id {
			found = file
		}
	}
	if found == nil {
		t.Fatalf("Rust detail did not list attachment %s: %#v", id, files)
	}
	req, err = http.NewRequestWithContext(ctx, "GET", base+"/api/file?task="+url.QueryEscape(task)+"&id="+url.QueryEscape(id), nil)
	if err != nil {
		t.Fatal(err)
	}
	res, err = client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	content, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatal(err)
	}
	return found, content
}

func blobFiles(t *testing.T, dir string) []string {
	t.Helper()
	var files []string
	root := filepath.Join(dir, "blobs")
	entries, err := os.ReadDir(root)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if entry.Type().IsRegular() {
			files = append(files, entry.Name())
		}
	}
	return files
}

func attachmentRows(t *testing.T, ctx context.Context, db *sql.DB, task string) int {
	t.Helper()
	var count int
	if err := db.QueryRowContext(ctx, `SELECT count(*) FROM attachments WHERE task_id=? AND deleted=0`, task).Scan(&count); err != nil {
		t.Fatal(err)
	}
	return count
}

func withoutID(t *testing.T, value map[string]any) map[string]any {
	t.Helper()
	copy := make(map[string]any, len(value))
	for key, item := range value {
		if key != "id" {
			copy[key] = item
		}
	}
	return copy
}

func TestAttachmentUploadMatchesRustAndReadsBack(t *testing.T) {
	db, cli, dir, rustTask := taskStore(t)
	temp := t.TempDir()
	t.Setenv("TMPDIR", temp)
	goTask := seedUploadTask(t, cli, dir, "Go upload target")
	sniffTask := seedUploadTask(t, cli, dir, "Go sniff target")
	rustSniffTask := seedUploadTask(t, cli, dir, "Rust sniff target")
	htmlTask := seedUploadTask(t, cli, dir, "Go html target")

	web := webRoutes("test", db, dir, "fixture-only", false, fixtureLimits())
	cookie := loginUploadWeb(t, web)
	ctx, base := rustTaskServer(t, dir)

	// The Rust server is the oracle: upload the same PDF through Rust, then
	// through the Go handler, and require the JSON contract to agree.
	status, want := rustUpload(t, ctx, base, rustTask, "fixture.pdf", []byte(uploadPDF))
	if status != 200 || want == nil {
		t.Fatalf("Rust upload: HTTP %d", status)
	}
	if want["name"] != "fixture.pdf" || want["mime"] != "application/pdf" || want["preview"] != "pdf" || want["present"] != true {
		t.Fatalf("Rust upload response: %#v", want)
	}
	got := goUpload(t, web, cookie, goTask, "fixture.pdf", strings.NewReader(uploadPDF), int64(len(uploadPDF)))
	if got.Code != 200 {
		t.Fatalf("Go upload: HTTP %d %s", got.Code, got.Body.String())
	}
	gotJSON := decodeJSON(t, got.Body)
	if !reflect.DeepEqual(withoutID(t, gotJSON), withoutID(t, want)) {
		t.Fatalf("Go upload response differs from Rust\nGo:   %#v\nRust: %#v", gotJSON, want)
	}
	id, _ := gotJSON["id"].(string)
	if id == "" {
		t.Fatalf("Go upload response has no id: %#v", gotJSON)
	}

	// Rust must see the attachment the Go handler wrote and serve its bytes.
	listed, content := rustAttachment(t, ctx, base, goTask, id)
	for _, key := range []string{"name", "mime", "size", "present", "preview"} {
		if listed[key] != want[key] {
			t.Fatalf("Rust readback %s = %#v, want %#v", key, listed[key], want[key])
		}
	}
	if string(content) != uploadPDF {
		t.Fatalf("Rust served %q, want %q", content, uploadPDF)
	}
	if n := attachmentRows(t, t.Context(), db, goTask); n != 1 {
		t.Fatalf("attachment rows = %d, want 1", n)
	}

	// Go's own download path serves the file as an attachment, unchanged.
	read := httptest.NewRequest("GET", "/api/file?task="+url.QueryEscape(goTask)+"&id="+url.QueryEscape(id), nil)
	read.AddCookie(cookie)
	download := httptest.NewRecorder()
	web.ServeHTTP(download, read)
	if download.Code != 200 {
		t.Fatalf("Go download: HTTP %d %s", download.Code, download.Body.String())
	}
	if download.Body.String() != uploadPDF {
		t.Fatalf("Go served %q, want %q", download.Body.String(), uploadPDF)
	}
	if disposition := download.Header().Get("Content-Disposition"); !strings.HasPrefix(disposition, "attachment;") {
		t.Fatalf("Go Content-Disposition = %q", disposition)
	}
	if download.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatal("Go download lost nosniff")
	}

	// A name with path separators is flattened the same way as Rust.
	status, wantNamed := rustUpload(t, ctx, base, rustSniffTask, "dir/sub\\name.bin", []byte(uploadPDF))
	if status != 200 || wantNamed == nil {
		t.Fatalf("Rust sanitized-name upload: HTTP %d", status)
	}
	if wantNamed["name"] != "dir_sub_name.bin" {
		t.Fatalf("Rust sanitized name = %#v", wantNamed["name"])
	}
	named := goUpload(t, web, cookie, sniffTask, "dir/sub\\name.bin", strings.NewReader(uploadPDF), int64(len(uploadPDF)))
	if named.Code != 200 {
		t.Fatalf("Go sanitized-name upload: HTTP %d %s", named.Code, named.Body.String())
	}
	namedJSON := decodeJSON(t, named.Body)
	if !reflect.DeepEqual(withoutID(t, namedJSON), withoutID(t, wantNamed)) {
		t.Fatalf("sanitized upload response differs\nGo:   %#v\nRust: %#v", namedJSON, wantNamed)
	}

	// An unknown extension is sniffed from the bytes: both servers agree.
	status, wantSniff := rustUpload(t, ctx, base, rustSniffTask, "scan", []byte(uploadPDF))
	if status != 200 || wantSniff == nil {
		t.Fatalf("Rust sniff upload: HTTP %d", status)
	}
	sniff := goUpload(t, web, cookie, sniffTask, "scan", strings.NewReader(uploadPDF), int64(len(uploadPDF)))
	if sniff.Code != 200 {
		t.Fatalf("Go sniff upload: HTTP %d %s", sniff.Code, sniff.Body.String())
	}
	sniffJSON := decodeJSON(t, sniff.Body)
	if !reflect.DeepEqual(withoutID(t, sniffJSON), withoutID(t, wantSniff)) {
		t.Fatalf("sniffed upload response differs\nGo:   %#v\nRust: %#v", sniffJSON, wantSniff)
	}
	if sniffJSON["name"] != "scan.pdf" || sniffJSON["mime"] != "application/pdf" || sniffJSON["preview"] != "pdf" {
		t.Fatalf("Go did not sniff the upload: %#v", sniffJSON)
	}

	// A name of only whitespace falls back to the temporary file's name in
	// both servers, as the Rust core does.
	status, wantBlank := rustUpload(t, ctx, base, rustSniffTask, "   ", []byte(uploadPDF))
	if status != 200 || wantBlank == nil {
		t.Fatalf("Rust blank-name upload: HTTP %d", status)
	}
	blank := goUpload(t, web, cookie, sniffTask, "   ", strings.NewReader(uploadPDF), int64(len(uploadPDF)))
	if blank.Code != 200 {
		t.Fatalf("Go blank-name upload: HTTP %d %s", blank.Code, blank.Body.String())
	}
	blankJSON := decodeJSON(t, blank.Body)
	if !reflect.DeepEqual(withoutID(t, blankJSON), withoutID(t, wantBlank)) {
		t.Fatalf("blank-name upload response differs\nGo:   %#v\nRust: %#v", blankJSON, wantBlank)
	}
	if blankJSON["name"] != "upload.pdf" {
		t.Fatalf("Go blank-name fallback = %#v, want the sniffed upload.pdf", blankJSON["name"])
	}

	// An HTML upload is still served as a download, never rendered in place.
	html := goUpload(t, web, cookie, htmlTask, "page.html", strings.NewReader("<script>alert(1)</script>"), int64(len("<script>alert(1)</script>")))
	if html.Code != 200 {
		t.Fatalf("Go html upload: HTTP %d %s", html.Code, html.Body.String())
	}
	htmlID, _ := decodeJSON(t, html.Body)["id"].(string)
	read = httptest.NewRequest("GET", "/api/file?task="+url.QueryEscape(htmlTask)+"&id="+url.QueryEscape(htmlID), nil)
	read.AddCookie(cookie)
	download = httptest.NewRecorder()
	web.ServeHTTP(download, read)
	if download.Code != 200 {
		t.Fatalf("Go html download: HTTP %d", download.Code)
	}
	if download.Header().Get("Content-Type") != "application/octet-stream" || !strings.HasPrefix(download.Header().Get("Content-Disposition"), "attachment") {
		t.Fatalf("Go served html as %q / %q", download.Header().Get("Content-Type"), download.Header().Get("Content-Disposition"))
	}
	if download.Body.String() != "<script>alert(1)</script>" {
		t.Fatalf("Go served html body %q", download.Body.String())
	}
}

const uploadLimitBytes = 1 << 20

func TestAttachmentUploadHonorsRustLimits(t *testing.T) {
	db, cli, dir, goTask := taskStore(t)
	temp := t.TempDir()
	t.Setenv("TMPDIR", temp)
	rustTask := seedUploadTask(t, cli, dir, "Rust limited target")

	// The Rust oracle declares the caps through its own environment, 1 MiB per
	// file and per task; starting it writes those bytes into the shared meta.
	// The Go handler is pinned to what the store holds when it starts, so it is
	// built after those bytes are written.
	ctx, base := rustUploadServer(t, dir, map[string]string{
		"LISTS_MAX_FILE_MB": "1", "LISTS_MAX_TASK_MB": "1",
	})
	var limitFile, limitTask string
	if err := db.QueryRowContext(t.Context(), `SELECT
		coalesce((SELECT value FROM meta WHERE key='max_file_bytes'), ''),
		coalesce((SELECT value FROM meta WHERE key='max_task_bytes'), '')`).Scan(&limitFile, &limitTask); err != nil {
		t.Fatal(err)
	}
	if limitFile != "1048576" || limitTask != "1048576" {
		t.Fatalf("Rust-declared limits = %q/%q, want 1 MiB per file and task", limitFile, limitTask)
	}
	limits := store.Limits{MaxFile: 1 << 20, MaxTask: 1 << 20}
	web := webRoutes("test", db, dir, "fixture-only", false, limits)
	cookie := loginUploadWeb(t, web)
	overBody := bytes.Repeat([]byte("a"), uploadLimitBytes+1)
	exactBody := bytes.Repeat([]byte("a"), uploadLimitBytes)

	// Declared length above the file cap: refused before the body is kept.
	over := goUpload(t, web, cookie, goTask, "file.bin", bytes.NewReader(overBody), int64(len(overBody)))
	if over.Code != 413 {
		t.Fatalf("Go declared-length upload: HTTP %d %s", over.Code, over.Body.String())
	}
	if body := strings.TrimSpace(over.Body.String()); body != `{"error":"too large: this server takes smaller files"}` {
		t.Fatalf("Go declared-length refusal = %s", body)
	}
	// Unknown length (chunked): the limit stops the stream while it is read,
	// and the handler reads bounded pieces rather than the whole body.
	stream := &chunkRecorder{data: overBody}
	chunked := httptest.NewRequest("POST", "/api/upload?task="+url.QueryEscape(goTask)+"&name=file.bin", stream)
	chunked.AddCookie(cookie)
	chunked.Header.Set("X-Lists", "1")
	chunkedRecorder := httptest.NewRecorder()
	web.ServeHTTP(chunkedRecorder, chunked)
	if chunkedRecorder.Code != 413 {
		t.Fatalf("Go unknown-length upload: HTTP %d %s", chunkedRecorder.Code, chunkedRecorder.Body.String())
	}
	if stream.maxRead > 64*1024 || stream.reads < 2 {
		t.Fatalf("Go read the upload in %d reads, largest %d bytes", stream.reads, stream.maxRead)
	}
	if n := attachmentRows(t, t.Context(), db, goTask); n != 0 {
		t.Fatalf("oversized uploads left %d attachment rows", n)
	}
	if files := blobFiles(t, dir); len(files) != 0 {
		t.Fatalf("oversized uploads left blobs: %v", files)
	}
	if leftovers := uploadTempDirs(t, temp); len(leftovers) != 0 {
		t.Fatalf("oversized uploads left temp dirs: %v", leftovers)
	}

	// The Rust oracle, on the same limits and the same fixture, agrees.
	status, rustOver := rustUploadBody(t, ctx, base, rustTask, "file.bin", overBody)
	if status != 413 {
		t.Fatalf("Rust oversized upload: HTTP %d", status)
	}
	if rustOver != `{"error":"too large: this server takes smaller files"}` {
		t.Fatalf("Rust oversized refusal = %s", rustOver)
	}

	// Exactly the file cap is accepted, and then the task cap counts it.
	exact := goUpload(t, web, cookie, goTask, "file.bin", bytes.NewReader(exactBody), int64(len(exactBody)))
	if exact.Code != 200 {
		t.Fatalf("Go upload at file cap: HTTP %d %s", exact.Code, exact.Body.String())
	}
	if n := attachmentRows(t, t.Context(), db, goTask); n != 1 {
		t.Fatalf("attachment rows after accepted upload = %d, want 1", n)
	}
	second := goUpload(t, web, cookie, goTask, "file.bin", bytes.NewReader(exactBody), int64(len(exactBody)))
	if second.Code != 413 {
		t.Fatalf("Go upload above task cap: HTTP %d %s", second.Code, second.Body.String())
	}
	if files := blobFiles(t, dir); len(files) != 1 {
		t.Fatalf("blob files after accepted upload = %v, want one", files)
	}

	// Rust gives the same statuses and the same task-cap text on its own task.
	status, _ = rustUploadBody(t, ctx, base, rustTask, "file.bin", exactBody)
	if status != 200 {
		t.Fatalf("Rust upload at file cap: HTTP %d", status)
	}
	status, rustSecond := rustUploadBody(t, ctx, base, rustTask, "file.bin", exactBody)
	if status != 413 {
		t.Fatalf("Rust upload above task cap: HTTP %d", status)
	}
	if body := strings.TrimSpace(second.Body.String()); body != rustSecond {
		t.Fatalf("task-cap text differs\nGo:   %s\nRust: %s", body, rustSecond)
	}
	if want := `{"error":"too large: the task holds 1048576 bytes and the file is 1048576 bytes; this device takes 1048576 bytes per task"}`; rustSecond != want {
		t.Fatalf("Rust task-cap refusal = %s", rustSecond)
	}
	// Both sides wrote the same bytes, so there is one shared blob.
	if files := blobFiles(t, dir); len(files) != 1 {
		t.Fatalf("blob files = %v, want exactly one", files)
	}
}

func rustUploadServer(t *testing.T, dir string, extraEnv map[string]string) (context.Context, string) {
	t.Helper()
	web := os.Getenv("LISTS_RUST_WEB")
	if web == "" {
		t.Skip("set LISTS_RUST_WEB to the baseline lists-web executable")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	t.Cleanup(cancel)
	cmd := exec.CommandContext(ctx, web)
	env := []string{"LISTS_WEB_LISTEN=127.0.0.1:0", "LISTS_WEB_DATA=" + dir, "LISTS_SYNC=off"}
	for key, value := range extraEnv {
		env = append(env, key+"="+value)
	}
	cmd.Env = env
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { cancel(); _ = cmd.Wait() })
	scanner := bufio.NewScanner(stdout)
	if !scanner.Scan() {
		t.Fatalf("Rust server did not announce its address: %v", scanner.Err())
	}
	addr, ok := strings.CutPrefix(scanner.Text(), "lists-web: http://127.0.0.1:")
	if !ok {
		t.Fatalf("unexpected Rust listener: %q", scanner.Text())
	}
	return ctx, "http://127.0.0.1:" + addr
}

func rustUploadBody(t *testing.T, ctx context.Context, base, task, name string, data []byte) (int, string) {
	t.Helper()
	req, err := http.NewRequestWithContext(ctx, "POST", base+"/api/upload?task="+url.QueryEscape(task)+"&name="+url.QueryEscape(name), bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("X-Lists", "1")
	client := &http.Client{Transport: &http.Transport{}}
	defer client.CloseIdleConnections()
	res, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatal(err)
	}
	return res.StatusCode, strings.TrimSpace(string(raw))
}

func TestAttachmentUploadLeavesNothingAfterFailedTransaction(t *testing.T) {
	db, _, dir, task := taskStore(t)
	temp := t.TempDir()
	t.Setenv("TMPDIR", temp)
	web := webRoutes("test", db, dir, "fixture-only", false, fixtureLimits())
	cookie := loginUploadWeb(t, web)
	ctx, base := rustTaskServer(t, dir)

	subtask := callRustUpload(t, ctx, base, map[string]any{"op": "addSubtask", "parent": task, "title": "Subtask target"})["id"].(string)

	// An unknown task is refused before anything is copied.
	missing := goUpload(t, web, cookie, "no-such-task", "file.bin", strings.NewReader("data"), 4)
	if missing.Code != 404 {
		t.Fatalf("Go upload to unknown task: HTTP %d %s", missing.Code, missing.Body.String())
	}
	if body := strings.TrimSpace(missing.Body.String()); body != `{"error":"not found: task no-such-task"}` {
		t.Fatalf("Go unknown-task refusal = %s", body)
	}
	// A subtask is refused for the same reason as Rust.
	sub := goUpload(t, web, cookie, subtask, "file.bin", strings.NewReader("data"), 4)
	if sub.Code != 400 {
		t.Fatalf("Go upload to subtask: HTTP %d %s", sub.Code, sub.Body.String())
	}
	if body := strings.TrimSpace(sub.Body.String()); body != `{"error":"invalid: a subtask has a title only"}` {
		t.Fatalf("Go subtask refusal = %s", body)
	}
	if files := blobFiles(t, dir); len(files) != 0 {
		t.Fatalf("refused uploads left blobs: %v", files)
	}

	// A transaction that fails after the content is copied must not leave the
	// content behind. A fixture trigger aborts the attachment register write.
	if _, err := db.ExecContext(t.Context(), `CREATE TRIGGER fail_attachment_register BEFORE INSERT ON fields
		WHEN NEW.kind='attachment' BEGIN SELECT RAISE(ABORT, 'injected attachment failure'); END`); err != nil {
		t.Fatal(err)
	}
	failed := goUpload(t, web, cookie, task, "file.bin", strings.NewReader("data"), 4)
	if failed.Code != 500 {
		t.Fatalf("Go upload with failing transaction: HTTP %d %s", failed.Code, failed.Body.String())
	}
	if n := attachmentRows(t, t.Context(), db, task); n != 0 {
		t.Fatalf("failed transaction left %d attachment rows", n)
	}
	if files := blobFiles(t, dir); len(files) != 0 {
		t.Fatalf("failed transaction left blobs: %v", files)
	}
	if leftovers := uploadTempDirs(t, temp); len(leftovers) != 0 {
		t.Fatalf("failed transaction left temp dirs: %v", leftovers)
	}
	status, detail := rustUpload(t, ctx, base, task, "file.bin", []byte("data"))
	if status == 200 || detail != nil {
		t.Fatalf("Rust accepted an upload the fixture trigger refuses: HTTP %d", status)
	}
}

// chunkRecorder hides the concrete type from httptest, leaving ContentLength
// at -1 as with a chunked request, and records how the handler reads it.
type chunkRecorder struct {
	data    []byte
	offset  int
	maxRead int
	reads   int
}

func (r *chunkRecorder) Read(p []byte) (int, error) {
	if len(p) > r.maxRead {
		r.maxRead = len(p)
	}
	if r.offset >= len(r.data) {
		return 0, io.EOF
	}
	read := copy(p, r.data[r.offset:])
	r.offset += read
	r.reads++
	return read, nil
}

func uploadTempDirs(t *testing.T, root string) []string {
	t.Helper()
	entries, err := os.ReadDir(root)
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), "lists-upload-") {
			names = append(names, entry.Name())
		}
	}
	return names
}

func callRustUpload(t *testing.T, ctx context.Context, base string, action map[string]any) map[string]any {
	t.Helper()
	body, err := json.Marshal(action)
	if err != nil {
		t.Fatal(err)
	}
	req, err := http.NewRequestWithContext(ctx, "POST", base+"/api/call", bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("X-Lists", "1")
	client := &http.Client{Transport: &http.Transport{}}
	defer client.CloseIdleConnections()
	res, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		t.Fatalf("Rust call %v: %s", action["op"], res.Status)
	}
	return decodeJSON(t, res.Body)
}

// TestFailedUploadKeepsBlobForConcurrentGoWriter races a Go upload that the
// fixture aborts against a Go upload of the same bytes to another task. The
// writer that fails must not remove the blob the other writer keeps. Each round
// uses fresh bytes, so the failing writer never sees an earlier reference.
func TestFailedUploadKeepsBlobForConcurrentGoWriter(t *testing.T) {
	db, cli, dir, _ := taskStore(t)
	temp := t.TempDir()
	t.Setenv("TMPDIR", temp)
	failing := seedUploadTask(t, cli, dir, "Failing concurrent target")
	succeeding := seedUploadTask(t, cli, dir, "Succeeding concurrent target")

	// The trigger aborts attachment registration only for the failing task.
	failingJSON, err := json.Marshal(failing)
	if err != nil {
		t.Fatal(err)
	}
	trigger := `CREATE TRIGGER fail_concurrent_upload BEFORE INSERT ON fields
		WHEN NEW.kind='attachment' AND NEW.field='task' AND NEW.value='` + string(failingJSON) + `'
		BEGIN SELECT RAISE(ABORT, 'injected concurrent failure'); END`
	if _, err := db.ExecContext(t.Context(), trigger); err != nil {
		t.Fatal(err)
	}
	web := webRoutes("test", db, dir, "fixture-only", false, fixtureLimits())
	cookie := loginUploadWeb(t, web)

	const rounds = 12
	for round := 0; round < rounds; round++ {
		body := []byte(uploadPDF + "round " + strconv.Itoa(round))
		sum := sha256.Sum256(body)
		digest := hex.EncodeToString(sum[:])
		start := make(chan struct{})
		var wg sync.WaitGroup
		var failed, kept *httptest.ResponseRecorder
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			failed = goUpload(t, web, cookie, failing, "example.pdf", bytes.NewReader(body), int64(len(body)))
		}()
		go func() {
			defer wg.Done()
			<-start
			kept = goUpload(t, web, cookie, succeeding, "example.pdf", bytes.NewReader(body), int64(len(body)))
		}()
		close(start)
		wg.Wait()

		if failed.Code != http.StatusInternalServerError {
			t.Fatalf("round %d: failed upload status = %d %s", round, failed.Code, failed.Body.String())
		}
		if kept.Code != http.StatusOK {
			t.Fatalf("round %d: kept upload status = %d %s", round, kept.Code, kept.Body.String())
		}
		if count := attachmentRows(t, t.Context(), db, failing); count != 0 {
			t.Fatalf("round %d: failed upload committed %d attachments", round, count)
		}
		if count := attachmentRows(t, t.Context(), db, succeeding); count != round+1 {
			t.Fatalf("round %d: kept uploads committed %d attachments", round, count)
		}
		data, err := os.ReadFile(filepath.Join(dir, "blobs", digest))
		if err != nil || !bytes.Equal(data, body) {
			t.Fatalf("round %d: failed upload discarded a blob the successful writer kept: %v", round, err)
		}
	}
	for _, name := range blobFiles(t, dir) {
		if strings.HasPrefix(name, ".upload-") {
			t.Fatalf("staged blob left behind: %s", name)
		}
	}
	if leftovers := uploadTempDirs(t, temp); len(leftovers) != 0 {
		t.Fatalf("concurrent uploads left temp dirs: %v", leftovers)
	}
	var integrity string
	if err := db.QueryRowContext(t.Context(), `PRAGMA integrity_check`).Scan(&integrity); err != nil {
		t.Fatal(err)
	}
	if integrity != "ok" {
		t.Fatalf("SQLite integrity = %q", integrity)
	}
}
