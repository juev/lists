package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"
)

type stalledCompactionList struct {
	syncFiles
	ctx       context.Context
	requested chan struct{}
	release   chan struct{}
}

func (s stalledCompactionList) List(string) ([]string, error) {
	close(s.requested)
	select {
	case <-s.release:
		return nil, nil
	case <-s.ctx.Done():
		return nil, s.ctx.Err()
	}
}

func TestWebSyncCompactionAllowsEdits(t *testing.T) {
	db := testWebSyncDB(t)
	importSQL(t, db, `INSERT INTO meta(key,value) VALUES ('own_seq','1')
		ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
	device := syncMergeText(t, db, `SELECT value FROM meta WHERE key='device'`)
	ctx, stop := context.WithTimeout(t.Context(), 5*time.Second)
	defer stop()
	remote := stalledCompactionList{ctx: ctx, requested: make(chan struct{}), release: make(chan struct{})}
	done := make(chan error, 1)
	go func() {
		done <- compactRegisters(ctx, db, remote, func() error { return nil }, device, time.Now())
	}()
	select {
	case <-remote.requested:
	case err := <-done:
		t.Fatalf("compaction ended before listing logs: %v", err)
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	editCtx, stopEdit := context.WithTimeout(ctx, 750*time.Millisecond)
	defer stopEdit()
	if _, err := db.ExecContext(editCtx, `INSERT INTO meta(key,value) VALUES ('test_edit','saved')`); err != nil {
		t.Fatalf("checking the remote log for compaction blocked a local database write: %v", err)
	}
	close(remote.release)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

func TestWebSyncVaultReadDoesNotBlockEdits(t *testing.T) {
	requested := make(chan struct{})
	release := make(chan struct{})
	finishRead := sync.OnceFunc(func() { close(release) })
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/lists/vault.json" {
			t.Errorf("unexpected vault request: %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		close(requested)
		select {
		case <-release:
			_, _ = w.Write([]byte(`{"format":2,"vault":"test-vault"}`))
		case <-r.Context().Done():
		}
	}))
	defer server.Close()
	defer finishRead()
	db := testWebSyncDB(t)
	importSQL(t, db, `INSERT INTO meta(key,value) VALUES ('sync',json_object('kind','webdav','url',?,'user','')),
		('go_webdav_vault','test-vault')`, server.URL)

	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	passed := make(chan error, 1)
	go func() {
		_, _, err := openPlainWebDAVBinding(ctx, db, server.URL, "", "")
		passed <- err
	}()
	select {
	case <-requested:
	case err := <-passed:
		t.Fatalf("vault binding ended before the read: %v", err)
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}

	editCtx, stopEdit := context.WithTimeout(ctx, 750*time.Millisecond)
	defer stopEdit()
	if _, err := db.ExecContext(editCtx, `INSERT INTO meta(key,value) VALUES ('test_edit','saved')`); err != nil {
		t.Fatalf("a slow vault read blocked a local database write: %v", err)
	}
	finishRead()
	if err := <-passed; err != nil {
		t.Fatal(err)
	}
}

func TestWebSyncPeriodicRetry(t *testing.T) {
	requests := make(chan struct{}, 10)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		select {
		case requests <- struct{}{}:
		default:
		}
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer server.Close()
	db := testWebSyncDB(t)
	importSQL(t, db, `INSERT INTO meta(key,value) VALUES ('sync',json_object('kind','webdav','url',?,'user',''))`, server.URL)
	config := testWebSyncConfig(t, map[string]string{"LISTS_SYNC": "webdav", "LISTS_SYNC_URL": server.URL})
	ctx, stop := context.WithTimeout(t.Context(), 5*time.Second)
	exchange := newWebSyncRuntime(ctx, db, nil, config, 0)
	done := make(chan struct{})
	go func() {
		defer close(done)
		exchange.run(time.Hour, 50*time.Millisecond)
	}()
	defer func() {
		stop()
		<-done
	}()
	// No startup pass, user edit, folder watcher or API call can trigger this.
	for range 2 {
		select {
		case <-requests:
		case <-ctx.Done():
			t.Fatal("periodic sync did not run and retry")
		}
	}
	var status string
	if err := db.QueryRowContext(ctx, `SELECT value FROM meta WHERE key='sync_error'`).Scan(&status); err != nil {
		t.Fatal(err)
	}
	if status != "webdav synchronization failed" {
		t.Fatalf("sync failure status: %q", status)
	}
}

func TestWebSyncReportsUnreadableCalDAVObjects(t *testing.T) {
	db := testWebSyncDB(t)
	importSQL(t, db, `INSERT INTO caldav_items(href,calendar,uid,etag,raw,problem) VALUES
		('/inbox/b.ics','/inbox/','','b','','body is too large'),
		('/inbox/a.ics','/inbox/','','a','','cannot read iCalendar body')`)
	exchange := newWebSyncRuntime(t.Context(), db, nil, webSyncConfig{
		storedSyncConfig: storedSyncConfig{Kind: "caldav"},
	}, 0)
	if err := exchange.saveStatus(t.Context(), time.UTC, "", ""); err != nil {
		t.Fatal(err)
	}
	const want = "not read, the rest is in sync: /inbox/a.ics cannot read iCalendar body; /inbox/b.ics body is too large"
	if got := syncMergeText(t, db, `SELECT value FROM meta WHERE key='sync_error'`); got != want {
		t.Fatalf("unreadable sync status: %q", got)
	}
	importSQL(t, db, `UPDATE caldav_items SET problem=NULL`)
	if err := exchange.saveStatus(t.Context(), time.UTC, "", ""); err != nil {
		t.Fatal(err)
	}
	if got := syncMergeText(t, db, `SELECT count(*) FROM meta WHERE key='sync_error'`); got != "0" {
		t.Fatal("sync status kept the error after all objects became readable")
	}
}
