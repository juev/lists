package main

import (
	"encoding/json"
	"errors"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// C32: a second move resumes only after the existing copies can be reconciled.
func TestCalDAVRetargetsPendingMoveWithRust(t *testing.T) {
	t.Run("move-again", func(t *testing.T) { testCalDAVRetargetPendingMove(t, false) })
	t.Run("trash", func(t *testing.T) { testCalDAVRetargetPendingMove(t, true) })
}

func testCalDAVRetargetPendingMove(t *testing.T, trash bool) {
	t.Helper()
	cli, dav := os.Getenv("LISTS_RUST_READER"), os.Getenv("LISTS_RUST_WEBDAV")
	if cli == "" || dav == "" {
		t.Skip("set LISTS_RUST_READER and LISTS_RUST_WEBDAV to the compiled Rust examples")
	}
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, "calendar"), 0700); err != nil {
		t.Fatal(err)
	}
	upstream := startRustWebDAV(t, dav, dir)
	var losePutReply atomic.Bool
	proxy := &httputil.ReverseProxy{
		Rewrite: func(req *httputil.ProxyRequest) { req.SetURL(upstream) },
		ModifyResponse: func(response *http.Response) error {
			r := response.Request
			if r.Method == http.MethodDelete && r.Header.Get("If-Match") == "" {
				t.Error("CalDAV move deleted an object without If-Match")
			}
			if r.Method == http.MethodPut && response.StatusCode/100 == 2 && losePutReply.Swap(false) {
				return errors.New("destination PUT reply lost")
			}
			return nil
		},
	}
	server := httptest.NewServer(proxy)
	defer server.Close()
	address := server.URL + "/calendar/"
	local, peer := t.TempDir(), t.TempDir()
	rust := rustWebDAVCLI(t, cli)
	const title = "Moved twice"
	id := strings.TrimSpace(rust(local, "add", title))
	rust(local, "caldav", address, "user")
	rust(peer, "caldav", address, "user")

	ctx := t.Context()
	db := importOpen(t, local)
	session := calDAVExchange{ctx: ctx, db: db, root: openFolderTestRoot(t, local), address: address, user: "user", password: "secret", now: time.Now()}
	listB, err := createList(ctx, db, "Intermediate", session.now)
	if err != nil {
		t.Fatal(err)
	}
	listC, err := createList(ctx, db, "Final", session.now)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := session.run(); err != nil {
		t.Fatal(err)
	}
	b, c := listB["id"].(string), listC["id"].(string)
	path := func(list string) string {
		return filepath.Join(dir, "calendar", list, calDAVObjectName(id))
	}
	aPath, bPath, cPath := path("lists-inbox"), path(b), path(c)
	addProperty := func(file, property string) {
		t.Helper()
		body := strings.Replace(string(folderTestRead(t, file)), "END:VTODO\r\n", property+"\r\nEND:VTODO\r\n", 1)
		if err := os.WriteFile(file, []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}
	const firstProperty = "X-ORIGINAL:Preserve me"
	addProperty(aPath, firstProperty)
	if _, err := moveTask(ctx, db, id, b, false, session.now); err != nil {
		t.Fatal(err)
	}
	losePutReply.Store(true)
	if _, err := session.run(); err == nil || !strings.Contains(err.Error(), "HTTP 502") {
		t.Fatalf("want lost reply after writing the intermediate object, got %v", err)
	}
	if got := string(folderTestRead(t, bPath)); !strings.Contains(got, firstProperty) {
		t.Fatalf("intermediate copy lost the original property: %s", got)
	}
	if trash {
		if _, err := writeField(ctx, db, "task", id, "deleted", "true", "", session.now); err != nil {
			t.Fatal(err)
		}
	} else {
		if _, err := moveTask(ctx, db, id, c, false, session.now); err != nil {
			t.Fatal(err)
		}
	}
	const lateProperty = "X-LATE:Only on the source"

	config := testWebSyncConfig(t, map[string]string{
		"LISTS_SYNC": "caldav", "LISTS_SYNC_URL": address,
		"LISTS_SYNC_USER": "user", "LISTS_SYNC_PASSWORD": "secret",
	})
	runtime := newWebSyncRuntime(ctx, db, session.root, config, 0)
	routes := webRoutesWithTokens("test", db, local, webAuthConfig{password: "fixture-only"}, fixtureLimits(), nil, nil, nil, runtime)
	cookie := tokenLogin(t, routes)
	sync := func() int {
		t.Helper()
		w := tokenCall(t, routes, cookie, "", `{"op":"sync"}`)
		var report struct{ Pulled, Pushed *int }
		if err := json.Unmarshal(w.Body.Bytes(), &report); w.Code != http.StatusOK ||
			err != nil || report.Pulled == nil || report.Pushed == nil {
			t.Fatalf("want a successful sync report, got HTTP %d: %s (%v)", w.Code, w.Body, err)
		}
		return *report.Pushed
	}
	lastError := func() *string {
		t.Helper()
		r := httptest.NewRequest(http.MethodGet, "/api/overview", nil)
		r.AddCookie(cookie)
		w := httptest.NewRecorder()
		routes.ServeHTTP(w, r)
		var overview struct{ Sync struct{ LastError *string } }
		if err := json.Unmarshal(w.Body.Bytes(), &overview); w.Code != http.StatusOK || err != nil {
			t.Fatalf("overview: HTTP %d: %s (%v)", w.Code, w.Body, err)
		}
		return overview.Sync.LastError
	}
	if !trash {
		copy := folderTestRead(t, bPath)
		if err := os.WriteFile(bPath, []byte("not iCalendar"), 0600); err != nil {
			t.Fatal(err)
		}
		sync()
		if status := lastError(); status == nil || !strings.Contains(*status, id) || !strings.Contains(*status, "unreadable") {
			t.Fatalf("overview did not identify a pending move with an unreadable copy: %v", status)
		}
		folderTestRead(t, aPath)
		if err := os.WriteFile(bPath, copy, 0600); err != nil {
			t.Fatal(err)
		}
	}
	addProperty(aPath, lateProperty)
	const otherTitle = "Unrelated task"
	other, _, err := quickAdd(ctx, db, otherTitle, "inbox", session.now)
	if err != nil {
		t.Fatal(err)
	}
	if pushed := sync(); pushed == 0 {
		t.Fatal("wanted a successful pass that pushed the unrelated task")
	}
	status := lastError()
	if status == nil {
		t.Fatal("overview did not report the move conflict")
	}
	if !strings.Contains(*status, id) || !strings.Contains(*status, "kept both") {
		t.Fatalf("want an item-level conflict in sync status, got %q", *status)
	}
	if got := string(folderTestRead(t, aPath)); !strings.Contains(got, lateProperty) {
		t.Fatal("the only copy of the late foreign property was removed")
	}
	if _, err := os.Stat(cPath); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("the conflicting task was published at C: %v", err)
	}
	if body := string(folderTestRead(t, filepath.Join(dir, "calendar", "lists-inbox", calDAVObjectName(other.ID)))); !strings.Contains(body, otherTitle) {
		t.Fatalf("the conflicted task blocked another task: %q", body)
	}

	addProperty(bPath, lateProperty)
	if pushed := sync(); pushed == 0 {
		t.Fatal("wanted the resolved move to make progress")
	}
	if status := lastError(); status != nil {
		t.Fatalf("sync status kept the conflict after the move finished: %q", *status)
	}
	for _, file := range []string{aPath, bPath} {
		if _, err := os.Stat(file); !errors.Is(err, fs.ErrNotExist) {
			t.Fatalf("previous object still exists at %s: %v", file, err)
		}
	}
	if trash {
		if _, err := os.Stat(cPath); !errors.Is(err, fs.ErrNotExist) {
			t.Fatalf("trashed task still has a CalDAV object: %v", err)
		}
		return
	}
	body := string(folderTestRead(t, cPath))
	if !strings.Contains(body, firstProperty) || !strings.Contains(body, lateProperty) {
		t.Fatalf("final object lost a foreign property: %s", body)
	}
	rust(peer, "sync")
	if got := rust(peer, "list"); !strings.Contains(got, c+"\t\t"+title+"\n") {
		t.Fatalf("Rust did not see the final move: %q", got)
	}
	if report, err := session.run(); err != nil || report.Pushed != 0 {
		t.Fatalf("settled move should not write again: %+v, %v", report, err)
	}
}
