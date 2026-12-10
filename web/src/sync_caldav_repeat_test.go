package main

import (
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/juev/lists/web/internal/caldav"
)

func TestCalDAVForeignRepeatCompletionWithRust(t *testing.T) {
	cli, dav := os.Getenv("LISTS_RUST_READER"), os.Getenv("LISTS_RUST_WEBDAV")
	if cli == "" || dav == "" {
		t.Skip("set LISTS_RUST_READER and LISTS_RUST_WEBDAV to the compiled Rust examples")
	}
	for _, tc := range []struct {
		name, status     string
		count            int
		noPrivateState   bool
		localCompletions int
		reschedule       bool
		reopenOnRetry    bool
		completeOnRetry  bool
	}{
		{name: "completed and rescheduled", status: "COMPLETED", count: 2, reschedule: true},
		{name: "cancelled without private state", status: "CANCELLED", count: 2, noPrivateState: true},
		{name: "last occurrence", status: "CANCELLED", count: 1},
		{name: "last occurrence reopened during sync", status: "CANCELLED", count: 1, reopenOnRetry: true},
		{name: "history outcome changed during sync", status: "CANCELLED", count: 2, completeOnRetry: true},
		{name: "already completed locally", status: "COMPLETED", count: 2, localCompletions: 1},
		{name: "successor already closed locally", status: "COMPLETED", count: 2, localCompletions: 2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			advances, wont := tc.count > 1, tc.status == "CANCELLED" && !tc.completeOnRetry
			dir := t.TempDir()
			if err := os.Mkdir(filepath.Join(dir, "calendar"), 0700); err != nil {
				t.Fatal(err)
			}
			address := startRustWebDAV(t, dav, dir).String() + "/calendar/"
			rust := rustWebDAVCLI(t, cli)
			goDir, rustDir := t.TempDir(), t.TempDir()
			id := strings.TrimSpace(rust(goDir, "add", "Daily task"))
			rust(goDir, "caldav", address, "user")
			db := importOpen(t, goDir)
			now := time.Now().Truncate(time.Minute)
			from := now.AddDate(0, 0, 2).Format(time.DateOnly)
			rule := fmt.Sprintf(`{"freq":"daily","interval":1,"count":%d}`, tc.count)
			for _, field := range [][2]string{{"due", `"` + from + `"`}, {"repeat", rule}} {
				if _, err := writeField(t.Context(), db, "task", id, field[0], field[1], "", now); err != nil {
					t.Fatal(err)
				}
			}
			session := calDAVExchange{ctx: t.Context(), db: db, root: openFolderTestRoot(t, goDir), address: address, user: "user", password: "secret", now: now}
			if _, err := session.run(); err != nil {
				t.Fatal(err)
			}
			rust(rustDir, "caldav", address, "user")
			rust(rustDir, "sync")
			if tc.localCompletions > 0 {
				if _, _, err := changeTaskCompletion(t.Context(), db, id, "complete", now); err != nil {
					t.Fatal(err)
				}
			}
			if tc.localCompletions == 2 {
				if _, _, err := changeTaskCompletion(t.Context(), db, id, "wontDo", now.Add(time.Minute)); err != nil {
					t.Fatal(err)
				}
			}

			href := syncMergeText(t, db, `SELECT href FROM caldav_items WHERE uid=?`, id)
			relative := strings.TrimPrefix(href, "/")
			path := filepath.Join(dir, relative)
			object, err := caldav.ParseCalendar(string(folderTestRead(t, path)))
			if err != nil {
				t.Fatal(err)
			}
			occurred, left := from, tc.count-1
			if tc.reschedule {
				day := now.AddDate(0, 0, 3)
				occurred, left = day.Format(time.DateOnly), tc.count
			}
			for _, child := range object.Children {
				if child.Name != "VTODO" {
					continue
				}
				if tc.reschedule {
					for i, property := range child.Properties {
						switch property.Name {
						case "DUE":
							child.Properties[i].Value = strings.ReplaceAll(occurred, "-", "")
						case "RRULE":
							child.Properties[i].Value = fmt.Sprintf("FREQ=DAILY;COUNT=%d", left+1)
						}
					}
				}
				child.Properties = slices.DeleteFunc(child.Properties, func(prop caldav.Property) bool {
					return prop.Name == "STATUS" || tc.noPrivateState && prop.Name == "X-LISTS-STATE"
				})
				child.Properties = append(child.Properties, caldav.Property{Name: "STATUS", Value: tc.status})
			}
			closed, err := caldav.SerializeCalendar(object)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(path, []byte(closed), 0600); err != nil {
				t.Fatal(err)
			}
			if tc.noPrivateState {
				importSQL(t, db, `CREATE TRIGGER reject_repeat_object BEFORE UPDATE OF raw ON caldav_items
					BEGIN SELECT RAISE(ABORT, 'foreign completion rollback'); END`)
				if _, err := session.run(); err == nil || !strings.Contains(err.Error(), "foreign completion rollback") {
					t.Fatalf("expected the occurrence transaction to roll back: %v", err)
				}
				if got := syncMergeText(t, db, `SELECT due FROM tasks WHERE id=?`, id); got != from {
					t.Fatalf("failed merge advanced the date to %s", got)
				}
				if got := syncMergeText(t, db, `SELECT count(*) FROM tasks WHERE log_of=?`, id); got != "0" {
					t.Fatalf("failed merge left %s history records", got)
				}
				importSQL(t, db, `DROP TRIGGER reject_repeat_object`)
			}
			requests := filepath.Join(dir, ".requests")
			if err := os.WriteFile(requests, nil, 0600); err != nil {
				t.Fatal(err)
			}
			if advances || tc.reopenOnRetry {
				// A foreign client changes the same closed occurrence during our PUT.
				raced := strings.Replace(closed, "END:VTODO\r\n", "DESCRIPTION:Edited during sync\r\nEND:VTODO\r\n", 1)
				if tc.reopenOnRetry {
					raced = strings.Replace(raced, "STATUS:CANCELLED\r\n", "STATUS:NEEDS-ACTION\r\n", 1)
				}
				if tc.completeOnRetry {
					stamp := now.Add(time.Minute).UTC().Format("20060102T150405Z")
					raced = strings.Replace(raced, "STATUS:CANCELLED\r\n", "STATUS:COMPLETED\r\nCOMPLETED:"+stamp+"\r\n", 1)
				}
				if err := os.WriteFile(filepath.Join(dir, ".race"), []byte(relative+"\n"+raced), 0600); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := session.run(); err != nil {
				t.Fatalf("sync foreign %s: %v", tc.status, err)
			}
			if advances || tc.reopenOnRetry {
				got := strings.Count(string(folderTestRead(t, requests)), "PUT "+href+"\n")
				if got != 2 {
					t.Fatalf("expected the first PUT to fail with 412, got %d PUTs", got)
				}
			}
			closedPath := path
			if advances {
				date, err := time.Parse(time.DateOnly, occurred)
				if err != nil {
					t.Fatal(err)
				}
				closedPath = filepath.Join(filepath.Dir(path), calDAVObjectName(occurrenceID(id, date)))
			}
			wire := string(folderTestRead(t, closedPath))
			wantStatus := tc.status
			if tc.completeOnRetry {
				wantStatus = "COMPLETED"
			}
			if tc.reopenOnRetry {
				if !strings.Contains(wire, "STATUS:NEEDS-ACTION\r\n") || strings.Contains(wire, "\r\nCOMPLETED:") {
					t.Fatal("foreign reopen did not reach the server")
				}
			} else if !strings.Contains(wire, "STATUS:"+wantStatus+"\r\n") || !strings.Contains(wire, "\r\nCOMPLETED:") ||
				strings.Contains(wire, "\r\nPERCENT-COMPLETE:100\r\n") == wont {
				t.Fatalf("unexpected status or completion properties in %s", closedPath)
			}
			if err := os.WriteFile(requests, nil, 0600); err != nil {
				t.Fatal(err)
			}
			rust(rustDir, "sync")
			rustDB := importOpen(t, rustDir)
			for _, replica := range []*sql.DB{db, rustDB} {
				if tc.reopenOnRetry {
					if got := syncMergeText(t, replica, `SELECT due || ':' || coalesce(done,'') || ':' || wont FROM tasks WHERE id=?`, id); got != occurred+"::0" {
						t.Fatalf("reopened task changed its date or stayed closed: %s", got)
					}
				} else {
					var successorClosed string
					if tc.localCompletions == 2 {
						successorClosed = now.Add(time.Minute).Format("2006-01-02T15:04")
					}
					assertCalDAVRepeatResult(t, replica, id, occurred, now, left, wont, successorClosed)
				}
			}
			session.now = now.Add(time.Hour)
			if report, err := session.run(); err != nil || report != (registerSyncReport{}) {
				t.Fatalf("settled sync was not a no-op: %+v, %v", report, err)
			}
			rust(rustDir, "sync")
			assertCalDAVReadOnly(t, requests)
			t.Logf("%s: Go and Rust agree on the task and history; settled syncs wrote nothing", tc.status)
		})
	}
}

func assertCalDAVRepeatResult(t *testing.T, db *sql.DB, id, from string, now time.Time, left int, wont bool, successorClosed string) {
	t.Helper()
	date, _ := time.Parse(time.DateOnly, from)
	stamp := now.Format("2006-01-02T15:04")
	flag := "0"
	if wont {
		flag = "1"
	}
	query := `SELECT due || ':' || coalesce(done,'') || ':' || wont FROM tasks WHERE id=?`
	if left == 0 {
		if got := syncMergeText(t, db, query, id); got != from+":"+stamp+":"+flag {
			t.Fatalf("last occurrence should close in place: %s", got)
		}
		if got := syncMergeText(t, db, `SELECT count(*) FROM tasks WHERE log_of=?`, id); got != "0" {
			t.Fatalf("last occurrence made %s extra history records", got)
		}
		return
	}
	next := date.AddDate(0, 0, 1).Format(time.DateOnly)
	successorState := "::0"
	if successorClosed != "" {
		successorState = ":" + successorClosed + ":1"
	}
	if got := syncMergeText(t, db, query, id); got != next+successorState {
		t.Fatalf("task did not advance exactly once or changed the successor's outcome: %s", got)
	}
	if got := syncMergeText(t, db, `SELECT notes || ':' || json_extract(repeat,'$.count') FROM tasks WHERE id=?`, id); got != fmt.Sprintf("Edited during sync:%d", left) {
		t.Fatalf("retry lost the note or reset the remaining count: %s", got)
	}
	if got := syncMergeText(t, db, `SELECT count(*) FROM tasks WHERE log_of=?`, id); got != "1" {
		t.Fatalf("expected one history record, got %s", got)
	}
	if got := syncMergeText(t, db, query, occurrenceID(id, date)); got != from+":"+stamp+":"+flag {
		t.Fatalf("history has the wrong date, closing time or outcome: %s", got)
	}
}

func TestCalDAVCompletionAfterNewerReopenIsNotAReplay(t *testing.T) {
	const oldStamp = `"000000000001-0000-aaaaaaaaaaaa"`
	const newStamp = `"000000000002-0000-aaaaaaaaaaaa"`
	before := &caldav.RemoteTask{Done: true, State: &caldav.TaskState{Fields: caldav.TaskRegisters{
		"done": {[]byte(`"2026-12-10T12:00"`), []byte(oldStamp)},
	}}}
	remote := &caldav.RemoteTask{Done: true, State: &caldav.TaskState{Fields: caldav.TaskRegisters{
		"done": {[]byte("null"), []byte(newStamp)},
	}}}
	if replayedCalDAVCompletion(before, remote) {
		t.Fatal("foreign completion after a newer reopen was discarded as a retry")
	}
}

func TestCalDAVReplayedStatusAcceptsScheduleEditsAfterNewPrivateState(t *testing.T) {
	const oldStamp = `"000000000001-0000-aaaaaaaaaaaa"`
	const newStamp = `"000000000002-0000-aaaaaaaaaaaa"`
	start := "2026-12-10"
	before := &caldav.RemoteTask{UID: "task", Start: &start, Done: true, State: &caldav.TaskState{Fields: caldav.TaskRegisters{
		"start": {[]byte(`"2026-12-10"`), []byte(oldStamp)},
	}}}
	remote := &caldav.RemoteTask{UID: "task", Start: &start, Done: true, State: &caldav.TaskState{Fields: caldav.TaskRegisters{
		"list":  {[]byte(`"inbox"`), []byte(oldStamp)},
		"start": {[]byte(`"2026-12-11"`), []byte(newStamp)},
	}}}
	session := calDAVExchange{}
	edits, err := session.foreignEdits(registerProjector{}, "inbox", calDAVReference(remote.State.Fields), remote, before, true, true)
	if err != nil || len(edits) != 1 || edits[0].key != "start" || edits[0].value != &start {
		t.Fatalf("cached schedule hid a foreign start-date edit: %+v, %v", edits, err)
	}
}
