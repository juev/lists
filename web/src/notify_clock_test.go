package main

import (
	"bufio"
	"bytes"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"os/exec"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/juev/lists/web/internal/store"
)

func TestScheduledWebPushWindowMatchesRust(t *testing.T) {
	db, cli, dir, _ := taskStore(t)
	ctx := t.Context()
	since := time.Date(2026, 10, 26, 8, 0, 0, 0, time.UTC)
	until := since.Add(time.Hour)
	for _, entry := range []struct{ title, due, reminder string }{
		{"Timed", "2026-10-26T09:00", ""},
		{"All day", "2026-10-26", ""},
		{"Reminder wins", "2026-10-26T08:40", "2026-10-26T08:30"},
		{"Explicit day", "", "2026-10-26"},
		{"At the cutoff", "2026-10-26T08:00", "2026-10-26T08:00"},
	} {
		out, err := exec.CommandContext(ctx, cli, dir, "add", entry.title).CombinedOutput()
		if err != nil {
			t.Fatalf("seed task: %v: %s", err, out)
		}
		id := strings.TrimSpace(string(out))
		for field, value := range map[string]string{"due": entry.due, "remind": entry.reminder} {
			if value != "" {
				if _, err := writeField(ctx, db, "task", id, field, strconv.Quote(value), "", since); err != nil {
					t.Fatal(err)
				}
			}
		}
	}
	allDay, summary := "09:00", "08:10"
	got, err := store.DueNotifications(ctx, db, since, until, []uint32{15, 0, 15}, &allDay, &summary)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 6 || got[0].Kind != "summary" || got[0].Count != 4 ||
		got[1].Title != "Reminder wins" || got[2].At != "2026-10-26T08:45" || got[5].At != "2026-10-26T09:00" {
		t.Fatalf("unexpected notification window: %+v", got)
	}
	out, err := exec.CommandContext(ctx, cli, dir, "due-notifications",
		"2026-10-26T08:00:00", "2026-10-26T09:00:00", allDay, summary, "15,0,15").CombinedOutput()
	if err != nil {
		t.Fatalf("Rust notification window: %v: %s", err, out)
	}
	var want []store.Notification
	lines := bufio.NewScanner(bytes.NewReader(out))
	for lines.Scan() {
		var row store.Notification
		if err := json.Unmarshal(lines.Bytes(), &row); err != nil {
			t.Fatal(err)
		}
		want = append(want, row)
	}
	if err := lines.Err(); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("Go and Rust windows differ: Go %+v, Rust %s", got, out)
	}

	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	push, err := openPushRegistry(root)
	if err != nil {
		t.Fatal(err)
	}
	receiver, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	var auth [16]byte
	rand.Read(auth[:])
	zone := "America/Santiago"
	push.browsers = []pushBrowser{{
		Endpoint: "https://push.example.invalid/subscription",
		P256DH:   base64.RawURLEncoding.EncodeToString(receiver.PublicKey().Bytes()),
		Auth:     base64.RawURLEncoding.EncodeToString(auth[:]),
		Zone:     &zone, Offset: -240, // Stale winter offset; October uses -180.
		pushSettings: pushSettings{Leads: []uint32{0}},
	}}
	var delivered []map[string]any
	push.client = &http.Client{Transport: pushTestTransport(func(r *http.Request) (*http.Response, error) {
		defer r.Body.Close()
		raw, err := io.ReadAll(io.LimitReader(r.Body, 4097))
		if err != nil || len(raw) > 4096 {
			t.Fatalf("invalid encrypted request: %v", err)
		}
		payload := decryptPushTestPayload(receiver, auth[:], raw)
		var data map[string]any
		if err := json.Unmarshal(payload, &data); err != nil {
			t.Fatalf("scheduled push did not decrypt: %v", err)
		}
		delivered = append(delivered, data)
		return &http.Response{StatusCode: 201, Body: http.NoBody}, nil
	})}
	at := time.Date(2026, 10, 26, 11, 30, 0, 0, time.UTC)
	push.tick(ctx, db, at.Add(-30*time.Second))
	if len(delivered) != 0 {
		t.Fatal("the first tick must not deliver old reminders")
	}
	push.tick(ctx, db, at)
	push.tick(ctx, db, at.Add(30*time.Second))
	if len(delivered) != 1 || delivered[0]["title"] != "Reminder wins" || delivered[0]["kind"] != "reminder" {
		t.Fatalf("adjacent windows did not send exactly the local reminder: %v", delivered)
	}
}

type pushTestTransport func(*http.Request) (*http.Response, error)

func (transport pushTestTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	return transport(r)
}
