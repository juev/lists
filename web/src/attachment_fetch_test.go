package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"net/http/httptrace"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// S35: the real HTTP server can fetch one attachment while its second pass
// is blocked downloading another attachment from the same WebDAV vault.
func TestStandaloneFetchesAttachmentAheadOfWebDAVWorker(t *testing.T) {
	cli := importOracle(t)
	dav := os.Getenv("LISTS_RUST_WEBDAV")
	if dav == "" {
		t.Skip("set LISTS_RUST_WEBDAV to the compiled Rust WebDAV example")
	}
	goWeb := buildStandaloneGoWeb(t)
	local, peer, vault, sources := t.TempDir(), t.TempDir(), t.TempDir(), t.TempDir()
	const collection = "/vault/"
	upstream := startRustWebDAV(t, dav, vault)
	type attachment struct {
		name, body, digest, id string
	}
	files := []attachment{
		{name: "one.txt", body: "First original attachment.\n"},
		{name: "two.txt", body: "Second original attachment.\n"},
		{name: "three.txt", body: "Third original attachment.\n"},
		{name: "four.txt", body: "Fourth original attachment.\n"},
	}
	for i := range files {
		files[i].digest = fmt.Sprintf("%x", sha256.Sum256([]byte(files[i].body)))
	}
	// The worker visits digests in sorted order. Hold the first GET at the
	// proxy, so the upstream fixture can still serve the other requests.
	slices.SortFunc(files, func(a, b attachment) int { return strings.Compare(a.digest, b.digest) })
	blobPath := func(a attachment) string {
		return collection + "lists/blobs/" + a.digest[:2] + "/" + a.digest
	}
	workerPath := blobPath(files[0])
	workerBlocked := make(chan struct{})
	signalBlocked := sync.OnceFunc(func() { close(workerBlocked) })
	foregroundPath := blobPath(files[1])
	foregroundStarted, foregroundDuplicate := make(chan struct{}), make(chan struct{})
	foregroundRelease := make(chan struct{})
	releaseForeground := sync.OnceFunc(func() { close(foregroundRelease) })
	defer releaseForeground()
	var foregroundReads atomic.Int32
	var reads atomic.Int32
	reverse := &httputil.ReverseProxy{Rewrite: func(req *httputil.ProxyRequest) { req.SetURL(upstream) }}
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, collection+"lists/blobs/") {
			if r.URL.Path == workerPath {
				signalBlocked()
				select {
				case <-r.Context().Done():
				case <-t.Context().Done():
				}
				return
			}
			reads.Add(1)
			if r.URL.Path == foregroundPath {
				switch foregroundReads.Add(1) {
				case 1:
					close(foregroundStarted)
				case 2:
					close(foregroundDuplicate)
				}
				select {
				case <-foregroundRelease:
				case <-r.Context().Done():
					return
				}
			}
		}
		reverse.ServeHTTP(w, r)
	}))
	t.Cleanup(proxy.Close)
	address := proxy.URL + collection

	rust := standaloneSyncRust(t, cli, "secret", "")
	otherTask := strings.TrimSpace(rust(local, "add", "Unrelated task"))
	rust(local, "webdav", address, "user")
	rust(local, "sync")
	rust(peer, "webdav", upstream.String()+collection, "user")
	task := strings.TrimSpace(rust(peer, "add", "Attachments published by Rust"))
	purgeTask := strings.TrimSpace(rust(peer, "add", "Attachment to be purged"))
	attach := func(task string, a *attachment) {
		t.Helper()
		source := filepath.Join(sources, a.name)
		if err := os.WriteFile(source, []byte(a.body), 0600); err != nil {
			t.Fatal(err)
		}
		a.id = strings.TrimSpace(rust(peer, "attach", task, source))
	}
	for i := range files[:3] {
		attach(task, &files[i])
	}
	attach(purgeTask, &files[3])
	rust(peer, "sync")
	worker, full, head, unavailable := files[0], files[1], files[2], files[3]
	remoteFile := func(a attachment) string {
		return filepath.Join(vault, strings.TrimPrefix(blobPath(a), "/"))
	}
	for _, a := range files {
		if got := folderTestRead(t, remoteFile(a)); string(got) != a.body {
			t.Fatalf("Rust did not publish %s", a.name)
		}
	}
	if err := os.Remove(remoteFile(unavailable)); err != nil {
		t.Fatal(err)
	}

	server := startWebProcess(t, goWeb, local, map[string]string{
		"LISTS_SYNC": "webdav", "LISTS_SYNC_URL": address,
		"LISTS_SYNC_USER": "user", "LISTS_SYNC_PASSWORD": "secret",
	})
	session := webLogin(t, t.Context(), server.base, local)
	select {
	case <-workerBlocked:
	case <-time.After(15 * time.Second):
		t.Fatal("the background worker did not reach the first digest")
	}
	client := handoffLoopbackClient(8 * time.Second)
	defer client.CloseIdleConnections()
	type reply struct {
		method, body string
		status       int
		header       http.Header
		err          error
	}
	read := func(ctx context.Context, method, taskID, fileID, byteRange string, cookie *http.Cookie) reply {
		query := url.Values{"task": {taskID}, "id": {fileID}}
		req, err := http.NewRequestWithContext(ctx, method, server.base+"/api/file?"+query.Encode(), nil)
		if err != nil {
			return reply{method: method, err: err}
		}
		if cookie != nil {
			req.AddCookie(cookie)
		}
		if byteRange != "" {
			req.Header.Set("Range", byteRange)
		}
		res, err := client.Do(req)
		if err != nil {
			return reply{method: method, err: err}
		}
		defer res.Body.Close()
		body, err := io.ReadAll(res.Body)
		return reply{method: method, status: res.StatusCode, body: string(body), header: res.Header, err: err}
	}
	expect := func(res reply, want int) (http.Header, string) {
		t.Helper()
		if res.status != want || res.err != nil {
			t.Fatalf("%s attachment: HTTP %d, want %d; body %q, read error %v", res.method, res.status, want, res.body, res.err)
		}
		return res.header, res.body
	}
	request := func(method, taskID, fileID, byteRange string, cookie *http.Cookie, want int) (http.Header, string) {
		t.Helper()
		return expect(read(t.Context(), method, taskID, fileID, byteRange, cookie), want)
	}
	assertPending := func(a attachment) {
		t.Helper()
		if _, err := os.Lstat(fixtureBlobPath(local, a.digest)); !errors.Is(err, fs.ErrNotExist) {
			t.Fatalf("%s should still be pending: %v", a.name, err)
		}
	}
	assertCached := func(a attachment) {
		t.Helper()
		if got := folderTestRead(t, fixtureBlobPath(local, a.digest)); string(got) != a.body {
			t.Fatalf("cached %s: got %q, want %q", a.name, got, a.body)
		}
	}
	assertReads := func(want int32) {
		t.Helper()
		if got := reads.Load(); got != want {
			t.Fatalf("WebDAV GETs outside the held request: got %d, want %d", got, want)
		}
	}
	assertWaiting := func(want int) {
		t.Helper()
		status, body := webCall(t, t.Context(), server.base, http.MethodGet, "/api/overview", session, "", "")
		var reply struct {
			Sync struct{ AttachmentsWaiting *int }
		}
		if err := json.Unmarshal(body, &reply); status != http.StatusOK || err != nil ||
			reply.Sync.AttachmentsWaiting == nil || *reply.Sync.AttachmentsWaiting != want {
			t.Fatalf("overview: HTTP %d, want %d waiting attachments; body %s, parse error %v", status, want, body, err)
		}
	}

	request(http.MethodGet, task, full.id, "", nil, http.StatusUnauthorized)
	request(http.MethodGet, otherTask, full.id, "", session, http.StatusNotFound)
	request(http.MethodGet, task, otherTask, "", session, http.StatusNotFound)
	assertReads(0)
	assertPending(full)
	assertWaiting(4)

	followers := []string{http.MethodHead, http.MethodGet}
	replies := make(chan reply, len(followers)+1)
	send := func(ctx context.Context, method string) {
		go func() { replies <- read(ctx, method, task, full.id, "", session) }()
	}
	send(t.Context(), http.MethodGet)
	select {
	case <-foregroundStarted:
	case <-time.After(5 * time.Second):
		t.Fatal("the initial GET did not reach WebDAV")
	}
	assertPending(full)
	sent := make(chan struct{}, len(followers))
	for _, method := range followers {
		markWritten := sync.OnceFunc(func() { sent <- struct{}{} })
		ctx := httptrace.WithClientTrace(t.Context(), &httptrace.ClientTrace{
			WroteRequest: func(info httptrace.WroteRequestInfo) {
				if info.Err == nil {
					markWritten()
				}
			},
		})
		send(ctx, method)
	}
	for range followers {
		select {
		case <-sent:
		case <-time.After(5 * time.Second):
			t.Fatal("a concurrent attachment request was not sent")
		}
	}
	// Give the sent requests time to reach DAV if they bypass coalescing.
	select {
	case <-foregroundDuplicate:
	case <-time.After(250 * time.Millisecond):
	}
	releaseForeground()
	for range cap(replies) {
		res := <-replies
		headers, body := expect(res, http.StatusOK)
		if res.method == http.MethodHead {
			if body != "" || headers.Get("Content-Length") != strconv.Itoa(len(full.body)) {
				t.Errorf("concurrent HEAD returned body %q, headers %v", body, headers)
			}
		} else if body != full.body {
			t.Errorf("concurrent GET returned %q, want %q", body, full.body)
		}
	}
	if got := foregroundReads.Load(); got != 1 {
		t.Errorf("concurrent GET and HEAD caused %d WebDAV GETs for one digest, want 1", got)
	}
	readsAfterConcurrent := reads.Load()
	assertCached(full)
	assertPending(head)
	assertPending(unavailable)
	assertPending(worker)
	assertWaiting(3)

	// A local copy still serves ranges after its remote copy becomes unavailable.
	if err := os.Remove(remoteFile(full)); err != nil {
		t.Fatal(err)
	}
	headers, body := request(http.MethodGet, task, full.id, "bytes=1-4", session, http.StatusPartialContent)
	if body != full.body[1:5] || headers.Get("Content-Range") != fmt.Sprintf("bytes 1-4/%d", len(full.body)) {
		t.Fatalf("range returned %q with Content-Range %q", body, headers.Get("Content-Range"))
	}
	assertCached(full)
	assertReads(readsAfterConcurrent)

	headers, body = request(http.MethodHead, task, head.id, "", session, http.StatusOK)
	if body != "" || headers.Get("Content-Length") != strconv.Itoa(len(head.body)) ||
		headers.Get("Accept-Ranges") != "bytes" ||
		headers.Get("Content-Disposition") != "attachment; filename*=UTF-8''"+head.name {
		t.Fatalf("HEAD returned body %q, headers %v", body, headers)
	}
	assertCached(head)
	assertReads(readsAfterConcurrent + 1)
	assertWaiting(2)

	request(http.MethodGet, purgeTask, unavailable.id, "", session, http.StatusBadGateway)
	assertPending(unavailable)
	assertReads(readsAfterConcurrent + 2)
	// Keep the size unchanged so the digest, rather than a length check, rejects it.
	corrupt := strings.Repeat("x", len(unavailable.body))
	if err := os.WriteFile(remoteFile(unavailable), []byte(corrupt), 0600); err != nil {
		t.Fatal(err)
	}
	request(http.MethodGet, purgeTask, unavailable.id, "", session, http.StatusBadGateway)
	assertPending(unavailable)
	assertReads(readsAfterConcurrent + 3)
	assertPending(worker)
	assertWaiting(2)

	// Restore valid content on DAV, but leave the attachment pending locally.
	if err := os.WriteFile(remoteFile(unavailable), []byte(unavailable.body), 0600); err != nil {
		t.Fatal(err)
	}
	status, bodyJSON := webCall(t, t.Context(), server.base, http.MethodPost, "/api/call", session, "",
		fmt.Sprintf(`{"op":"delete","id":%q}`, purgeTask))
	if status != http.StatusOK {
		t.Fatalf("trash the task: HTTP %d: %s", status, bodyJSON)
	}
	status, bodyJSON = webCall(t, t.Context(), server.base, http.MethodPost, "/api/call", session, "", `{"op":"emptyTrash"}`)
	var purged struct{ Removed int }
	if err := json.Unmarshal(bodyJSON, &purged); status != http.StatusOK || err != nil || purged.Removed != 1 {
		t.Fatalf("purge the task: HTTP %d: %s (%v)", status, bodyJSON, err)
	}
	assertPending(unavailable)
	if got := folderTestRead(t, remoteFile(unavailable)); string(got) != unavailable.body {
		t.Fatal("the purged task's attachment must still be on DAV for this check")
	}
	res := read(t.Context(), http.MethodGet, purgeTask, unavailable.id, "", session)
	if res.status != http.StatusNotFound || res.err != nil {
		t.Errorf("download after purge: HTTP %d, want 404; body %q, read error %v", res.status, res.body, res.err)
	}
	assertReads(readsAfterConcurrent + 3)
	assertPending(unavailable)
}
