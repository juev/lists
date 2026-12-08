package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"sync/atomic"
	"testing"
	"time"

	"github.com/juev/lists/core"
)

func TestPushTickUsesBrowserWinterTimeAndDoesNotReplay(t *testing.T) {
	reader := os.Getenv("LISTS_RUST_READER")
	if reader == "" {
		t.Skip("set LISTS_RUST_READER to seed the Rust database")
	}
	ctx, dir := t.Context(), t.TempDir()
	if out, err := exec.CommandContext(ctx, reader, dir, "list").CombinedOutput(); err != nil {
		t.Fatalf("Rust database: %v %s", err, out)
	}
	db, err := core.OpenDatabase(dir, "rw")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	p, err := openPush(root)
	if err != nil {
		t.Fatal(err)
	}
	at := time.Date(2026, 10, 26, 9, 0, 0, 0, time.UTC)
	for _, fixture := range []struct{ title, due string }{{"Catch only this task", "2026-10-26T10:00"}, {"Already missed", "2026-10-26T09:59"}} {
		task, err := core.QuickAdd(ctx, db, "", fixture.title, at)
		if err != nil {
			t.Fatal(err)
		}
		if err := core.SetTaskDate(ctx, db, task.ID, "due", fixture.due, at); err != nil {
			t.Fatal(err)
		}
	}
	var deliveries atomic.Int32
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		deliveries.Add(1)
		w.WriteHeader(http.StatusCreated)
	}))
	defer upstream.Close()
	p.client = upstream.Client()
	zone := "Europe/Berlin"
	p.browsers = []pushBrowser{{Endpoint: upstream.URL, Zone: &zone, Offset: 120,
		P256DH: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4", Auth: "BTBZMqHH6r4Tts7J_aSIgg",
		pushSettings: pushSettings{Leads: []uint{0}}}}
	for _, tc := range []struct {
		offset time.Duration
		count  int32
	}{{-30 * time.Second, 0}, {0, 1}, {30 * time.Second, 1}, {time.Minute, 1}} {
		p.tick(ctx, db, at.Add(tc.offset))
		if got := deliveries.Load(); got != tc.count {
			t.Fatalf("at %s: deliveries = %d, want %d", tc.offset, got, tc.count)
		}
	}
}
