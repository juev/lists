package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// S12, S49: a standalone Go server configured only through its environment
// creates or joins a file vault and exchanges edits with a separate Rust device.
func TestStandaloneFileSyncFirstJoinInterop(t *testing.T) {
	cli := importOracle(t)
	goWeb := buildStandaloneGoWeb(t)
	for _, mode := range []string{"folder", "webdav"} {
		for _, remoteState := range []string{"empty", "existing"} {
			t.Run(mode+"/"+remoteState, func(t *testing.T) {
				remote := t.TempDir()
				env := map[string]string{"LISTS_SYNC": mode, "LISTS_SYNC_PATH": remote}
				rustConfig := []string{mode, remote}
				if mode == "webdav" {
					dav := os.Getenv("LISTS_RUST_WEBDAV")
					if dav == "" {
						t.Skip("set LISTS_RUST_WEBDAV to the compiled Rust WebDAV example")
					}
					// The collection itself does not exist when the first client starts.
					address := startRustWebDAV(t, dav, remote).String() + "/collection/"
					remote = filepath.Join(remote, "collection")
					env = map[string]string{
						"LISTS_SYNC": mode, "LISTS_SYNC_URL": address,
						"LISTS_SYNC_USER": "user", "LISTS_SYNC_PASSWORD": "secret",
					}
					rustConfig = []string{mode, address, "user"}
				}
				testStandaloneFileSyncFirstJoin(t, goWeb, cli, remote, env, rustConfig, remoteState == "existing")
			})
		}
	}
}

func testStandaloneFileSyncFirstJoin(t *testing.T, goWeb, cli, remote string, env map[string]string, rustConfig []string, existing bool) {
	t.Helper()
	goDir, rustDir := t.TempDir(), t.TempDir()
	rust := standaloneSyncRust(t, cli, env["LISTS_SYNC_PASSWORD"], "")
	ctx := t.Context()
	start := func(env map[string]string) (*webProcess, *http.Cookie) {
		t.Helper()
		process := startWebProcess(t, goWeb, goDir, env)
		return process, webLogin(t, ctx, process.base, goDir)
	}
	call := func(process *webProcess, session *http.Cookie, request string, reply any) {
		t.Helper()
		status, body := webCall(t, ctx, process.base, http.MethodPost, "/api/call", session, "", request)
		if err := json.Unmarshal(body, reply); status != http.StatusOK || err != nil {
			t.Fatalf("%s: HTTP %d: %s (%v)", request, status, body, err)
		}
	}
	const goTitle = "Task created by the Go server"
	add := func(process *webProcess, session *http.Cookie) string {
		t.Helper()
		var added struct{ ID, Title string }
		call(process, session, `{"op":"quickAdd","scope":"inbox","text":"`+goTitle+`"}`, &added)
		if added.ID == "" || added.Title != goTitle {
			t.Fatalf("add task: %+v", added)
		}
		return added.ID
	}
	assertTask := func(process *webProcess, session *http.Cookie, id, title, notes string) {
		t.Helper()
		status, body := webCall(t, ctx, process.base, http.MethodGet, "/api/task?id="+url.QueryEscape(id), session, "", "")
		var reply struct {
			Task struct{ ID, Title, Notes string }
		}
		if err := json.Unmarshal(body, &reply); status != http.StatusOK || err != nil ||
			reply.Task.ID != id || reply.Task.Title != title || reply.Task.Notes != notes {
			t.Fatalf("read task %s %q with notes %q: HTTP %d: %s (%v)", id, title, notes, status, body, err)
		}
	}
	assertHeaders := func() ([]byte, []byte) {
		t.Helper()
		read := func(path string, format int) ([]byte, string) {
			t.Helper()
			body := folderTestRead(t, filepath.Join(remote, path))
			var header struct {
				Format int
				Vault  string
			}
			if err := json.Unmarshal(body, &header); err != nil || header.Format != format || header.Vault == "" {
				t.Fatalf("%s: want format %d and a vault ID, got %s (%v)", path, format, body, err)
			}
			return body, header.Vault
		}
		current, id := read("lists/vault.json", 2)
		legacy, legacyID := read("lists/v1/vault.json", 3)
		if legacyID != id {
			t.Fatalf("vault ID %q differs from move marker ID %q", id, legacyID)
		}
		return current, legacy
	}

	var original, originalMarker []byte
	assertUnchangedHeaders := func() {
		t.Helper()
		current, marker := assertHeaders()
		if !bytes.Equal(current, original) {
			t.Fatalf("lists/vault.json changed from %s to %s", original, current)
		}
		if !bytes.Equal(marker, originalMarker) {
			t.Fatalf("lists/v1/vault.json changed from %s to %s", originalMarker, marker)
		}
	}

	var goID, rustID string
	const rustTitle = "Task published by Rust before Go joined"
	if existing {
		rust(rustDir, rustConfig...)
		rustID = strings.TrimSpace(rust(rustDir, "add", rustTitle))
		rust(rustDir, "sync")
		original, originalMarker = assertHeaders()

		offline, session := start(map[string]string{"LISTS_SYNC": "off"})
		goID = add(offline, session)
		if err := offline.stop(); err != nil {
			t.Fatal(err)
		}
	}

	process, session := start(env)
	syncGo := func() {
		t.Helper()
		var report struct{ Pulled, Pushed *int }
		call(process, session, `{"op":"sync"}`, &report)
		if report.Pulled == nil || report.Pushed == nil {
			t.Fatalf("expected a sync report, got %+v", report)
		}
	}
	syncGo()
	if existing {
		assertUnchangedHeaders()
		assertTask(process, session, rustID, rustTitle, "")
		assertTask(process, session, goID, goTitle, "")
	} else {
		original, originalMarker = assertHeaders()
		goID = add(process, session)
		syncGo()
		rust(rustDir, rustConfig...)
	}
	rust(rustDir, "sync")
	if got := rust(rustDir, "list"); !strings.Contains(got, "inbox\t\t"+goTitle+"\n") {
		t.Fatalf("Rust did not receive Go's task: %q", got)
	}

	taskID, taskTitle := goID, goTitle
	if existing {
		taskID, taskTitle = rustID, rustTitle
	}
	const rustNote = "Note edited by Rust"
	rust(rustDir, "note", taskID, rustNote)
	rust(rustDir, "sync")
	syncGo()
	assertTask(process, session, taskID, taskTitle, rustNote)

	if err := process.stop(); err != nil {
		t.Fatal(err)
	}
	process, session = start(env)
	assertTask(process, session, taskID, taskTitle, rustNote)

	const goNote = "Note edited by Go after restart"
	var edited struct{ OK bool }
	call(process, session, `{"op":"setNotes","id":`+strconv.Quote(taskID)+`,"value":"`+goNote+`"}`, &edited)
	if !edited.OK {
		t.Fatalf("setNotes did not report success: %+v", edited)
	}
	syncGo()
	rust(rustDir, "sync")
	if got := strings.TrimSpace(rust(rustDir, "note", taskID)); got != strconv.Quote(goNote) {
		t.Fatalf("Rust read note %s, want %q", got, goNote)
	}
	assertUnchangedHeaders()
}
