package store

import (
	"bufio"
	"bytes"
	"database/sql"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"testing"
	"time"
)

func TestDueNotificationsMatchesRustWindow(t *testing.T) {
	ctx := t.Context()
	dir := filepath.Join(t.TempDir(), "data")
	now := time.Date(2026, 10, 26, 8, 0, 0, 0, time.UTC)
	if err := Initialize(ctx, dir, now); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite3", filepath.Join(dir, "lists.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	archived, _, err := CreateList(ctx, db, "Archived", now)
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range []struct{ title, due, remind, list string }{
		{"Timed", "2026-10-26T09:00", "", "inbox"},
		{"All day", "2026-10-26", "", "inbox"},
		{"Reminder wins", "2026-10-26T08:40", "2026-10-26T08:30", "inbox"},
		{"Explicit day", "", "2026-10-26", "inbox"},
		{"Archived", "2026-10-26T09:00", "", archived},
		{"At the cutoff", "2026-10-26T08:00", "2026-10-26T08:00", "inbox"},
	} {
		id, err := CreateTask(ctx, db, item.list, item.title, now)
		if err != nil {
			t.Fatal(err)
		}
		for field, value := range map[string]string{"due": item.due, "remind": item.remind} {
			if value != "" {
				if err := SetTaskDate(ctx, db, id, field, value, now); err != nil {
					t.Fatal(err)
				}
			}
		}
	}
	if err := SetListField(ctx, db, archived, "archived", "true", now); err != nil {
		t.Fatal(err)
	}
	allDay, summary := "09:00", "08:10"
	until := now.Add(time.Hour)
	got, err := DueNotifications(ctx, db, now, until, []uint{15, 0, 15}, &allDay, &summary)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 6 || got[0].Kind != "summary" || got[0].Count != 4 || got[1].Title != "Reminder wins" || got[2].At != "2026-10-26T08:45" || got[5].At != "2026-10-26T09:00" {
		t.Fatalf("unexpected window: %+v", got)
	}
	if reader := os.Getenv("LISTS_RUST_READER"); reader != "" {
		out, err := exec.CommandContext(ctx, reader, dir, "due-notifications", "2026-10-26T08:00:00", "2026-10-26T09:00:00", allDay, summary, "15,0,15").CombinedOutput()
		if err != nil {
			t.Fatalf("Rust notification window: %v\n%s", err, out)
		}
		var want []Notification
		s := bufio.NewScanner(bytes.NewReader(out))
		for s.Scan() {
			var row Notification
			if err := json.Unmarshal(s.Bytes(), &row); err != nil {
				t.Fatal(err)
			}
			want = append(want, row)
		}
		if err := s.Err(); err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(got, want) {
			g, _ := json.Marshal(got)
			t.Fatalf("Go: %s\nRust: %s", g, out)
		}
	}
}
