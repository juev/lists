package main

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/juev/lists/web/internal/ntfy"
)

func TestNudgeListenerCatchesUpAfterTopicSwitch(t *testing.T) {
	first, next := strings.Repeat("f", 32), strings.Repeat("a", 32)
	oldRequest, nextRequest, accept := make(chan struct{}), make(chan struct{}), make(chan struct{})
	broker := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/" + first + "/json":
			close(oldRequest)
		case "/" + next + "/json":
			close(nextRequest)
			select {
			case <-accept:
			case <-r.Context().Done():
				return
			}
		default:
			t.Errorf("unexpected subscription: %s", r.URL.Path)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	}))
	defer broker.Close()
	ctx, stop := context.WithTimeout(t.Context(), 5*time.Second)
	defer stop()
	db := testWebSyncDB(t)
	importSQL(t, db, `INSERT INTO meta(key,value) VALUES ('push_topic',?)`, first)
	client, err := ntfy.New(broker.URL, "")
	if err != nil {
		t.Fatal(err)
	}
	p, err := openSyncNudges(ctx, ctx, db, client)
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		p.listen()
	}()
	defer func() {
		stop()
		<-done
	}()
	select {
	case <-oldRequest:
	case <-ctx.Done():
		t.Fatal("original subscription did not start")
	}
	want := broker.URL + "/" + next
	if got, err := p.reconcile(ctx, map[string]string{"aaaaaaaaaaaa": want}); err != nil || got != want {
		t.Fatalf("new endpoint: %q, %v", got, err)
	}
	select {
	case <-nextRequest:
	case <-ctx.Done():
		t.Fatal("new subscription did not start")
	}
	select {
	case <-p.incoming:
		t.Fatal("catch-up ran before the new subscription was listening")
	default:
	}
	close(accept)
	select {
	case <-p.incoming:
	case <-ctx.Done():
		t.Fatal("the new subscription did not trigger a catch-up")
	}
}

func TestFileNudgesShareRustTopicAndRemoveRegistration(t *testing.T) {
	ctx := t.Context()
	db := testWebSyncDB(t)
	folder := folderSyncFiles{openFolderTestRoot(t, t.TempDir())}
	files := webSyncFiles{registers: folder, verify: func() error { return nil }}
	const server = "https://push.example.test"
	const token = "fixture-token-held-in-memory"
	importSQL(t, db, `INSERT INTO meta(key,value) VALUES ('push_topic',?)`, strings.Repeat("d", 32))
	want := server + "/" + strings.Repeat("b", 32)
	addresses := []string{
		want,
		server + ".other/" + strings.Repeat("0", 32),
		"https://distributor.example.test/address",
	}
	for i, address := range addresses {
		body, err := json.Marshal(fileNudge{Version: 1, URL: address})
		if err != nil {
			t.Fatal(err)
		}
		if err := folder.Put(nudgeDir+"/"+strings.Repeat(string(rune('a'+i)), 12)+".json", body, true, files.verify); err != nil {
			t.Fatal(err)
		}
	}

	client, err := ntfy.New(server+"/", token)
	if err != nil {
		t.Fatal(err)
	}
	p, err := openSyncNudges(ctx, ctx, db, client)
	if err != nil {
		t.Fatal(err)
	}
	if err := p.syncFileAddresses(ctx, files, false); err != nil {
		t.Fatal(err)
	}
	name := nudgeDir + "/" + p.device + ".json"
	body, err := folder.Get(name, 4096)
	var advertised fileNudge
	if err != nil || json.Unmarshal(body, &advertised) != nil || advertised != (fileNudge{Version: 1, URL: want}) {
		t.Fatalf("push registration is not Rust-compatible: %q, %v", body, err)
	}
	if got := syncMergeText(t, db, `SELECT value FROM meta WHERE key='push_endpoint'`); got != want {
		t.Fatalf("subscribed endpoint was not persisted: %q", got)
	}
	if got := syncMergeText(t, db, `SELECT count(*) FROM meta WHERE instr(value,?)!=0`, token); got != "0" {
		t.Fatal("ntfy token was written to metadata")
	}
	select {
	case <-p.outgoing:
		t.Fatal("registration alone notified peers")
	default:
	}
	if err := p.syncFileAddresses(ctx, files, true); err != nil {
		t.Fatal(err)
	}
	select {
	case sent := <-p.outgoing:
		slices.Sort(sent)
		slices.Sort(addresses)
		if !slices.Equal(sent, addresses) {
			t.Fatalf("outgoing addresses: %q, want %q", sent, addresses)
		}
	default:
		t.Fatal("an upload did not queue peer notifications")
	}

	disabled, err := ntfy.New("", "")
	if err != nil {
		t.Fatal(err)
	}
	without, err := openSyncNudges(ctx, ctx, db, disabled)
	if err != nil {
		t.Fatal(err)
	}
	if err := without.syncFileAddresses(ctx, files, false); err != nil {
		t.Fatal(err)
	}
	if _, err := folder.Get(name, 4096); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("disabled subscription left its remote registration: %v", err)
	}
	if got := syncMergeText(t, db, `SELECT count(*) FROM meta WHERE key IN ('push_server','push_endpoint','push_published')`); got != "0" {
		t.Fatal("disabled subscription left an active endpoint")
	}
}

type lostNudgePublication struct{ syncFiles }

func (s lostNudgePublication) Put(name string, body []byte, replace bool, check func() error) error {
	if err := s.syncFiles.Put(name, body, replace, check); err != nil {
		return err
	}
	return errors.New("publication reply lost")
}

func TestFileNudgesRemoveUnacknowledgedRegistration(t *testing.T) {
	ctx := t.Context()
	db := testWebSyncDB(t)
	folder := folderSyncFiles{openFolderTestRoot(t, t.TempDir())}
	files := webSyncFiles{registers: lostNudgePublication{folder}, verify: func() error { return nil }}
	client, err := ntfy.New("https://push.example.test", "")
	if err != nil {
		t.Fatal(err)
	}
	on, err := openSyncNudges(ctx, ctx, db, client)
	if err != nil {
		t.Fatal(err)
	}
	if err := on.syncFileAddresses(ctx, files, false); err == nil || err.Error() != "publication reply lost" {
		t.Fatalf("want lost reply after writing the address, got %v", err)
	}
	name := nudgeDir + "/" + on.device + ".json"
	if _, err := folder.Get(name, 4096); err != nil {
		t.Fatalf("the remote publication did not take effect: %v", err)
	}
	if published, pending, err := on.fileRegistration(ctx); err != nil || published != "" || !pending {
		t.Fatalf("uncertain publication state: %q, pending=%t, %v", published, pending, err)
	}

	disabled, err := ntfy.New("", "")
	if err != nil {
		t.Fatal(err)
	}
	off, err := openSyncNudges(ctx, ctx, db, disabled)
	if err != nil {
		t.Fatal(err)
	}
	files.registers = folder
	if err := off.syncFileAddresses(ctx, files, false); err != nil {
		t.Fatal(err)
	}
	if _, err := folder.Get(name, 4096); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("disabled subscription left an unacknowledged address: %v", err)
	}
	if published, pending, err := off.fileRegistration(ctx); err != nil || published != "" || !pending {
		t.Fatalf("removed registration state: %q, pending=%t, %v", published, pending, err)
	}
}

func TestFileNudgesRemoveLatePublicationAfterNotFound(t *testing.T) {
	ctx := t.Context()
	db := testWebSyncDB(t)
	folder := folderSyncFiles{openFolderTestRoot(t, t.TempDir())}
	files := webSyncFiles{registers: folder, verify: func() error { return nil }}
	importSQL(t, db, `INSERT INTO meta(key,value) VALUES (?, '1')`, pendingNudgeKey)
	client, err := ntfy.New("", "")
	if err != nil {
		t.Fatal(err)
	}
	p, err := openSyncNudges(ctx, ctx, db, client)
	if err != nil {
		t.Fatal(err)
	}
	// The first DELETE sees no file. A MOVE whose caller was previously
	// cancelled takes effect afterwards.
	if err := p.syncFileAddresses(ctx, files, false); err != nil {
		t.Fatal(err)
	}
	name := nudgeDir + "/" + p.device + ".json"
	if err := folder.Put(name, []byte(`{"v":1,"url":"https://old.example.test/topic"}`), true, files.verify); err != nil {
		t.Fatal(err)
	}
	if err := p.syncFileAddresses(ctx, files, false); err != nil {
		t.Fatal(err)
	}
	if _, err := folder.Get(name, 4096); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("the late registration was left in storage: %v", err)
	}
}

func TestFileNudgesRestoreAddressAfterLatePublication(t *testing.T) {
	ctx := t.Context()
	db := testWebSyncDB(t)
	folder := folderSyncFiles{openFolderTestRoot(t, t.TempDir())}
	files := webSyncFiles{registers: folder, verify: func() error { return nil }}
	importSQL(t, db, `INSERT INTO meta(key,value) VALUES (?, '1')`, pendingNudgeKey)
	client, err := ntfy.New("https://new.example.test", "")
	if err != nil {
		t.Fatal(err)
	}
	p, err := openSyncNudges(ctx, ctx, db, client)
	if err != nil {
		t.Fatal(err)
	}
	if err := p.syncFileAddresses(ctx, files, false); err != nil {
		t.Fatal(err)
	}
	name := nudgeDir + "/" + p.device + ".json"
	want, err := folder.Get(name, 4096)
	if err != nil {
		t.Fatal(err)
	}
	// A late write for the old server arrives after the new address was confirmed.
	if err := folder.Put(name, []byte(`{"v":1,"url":"https://old.example.test/topic"}`), true, files.verify); err != nil {
		t.Fatal(err)
	}
	if err := p.syncFileAddresses(ctx, files, false); err != nil {
		t.Fatal(err)
	}
	if got, err := folder.Get(name, 4096); err != nil || string(got) != string(want) {
		t.Fatalf("the new registration was not restored: %q, %v", got, err)
	}
}
