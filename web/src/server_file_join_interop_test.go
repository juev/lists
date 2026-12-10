package main

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// S12, S46, S49: a standalone Go server creates, joins or upgrades a file
// vault and exchanges edits with a separate Rust device.
func TestStandaloneFileSyncFirstJoinInterop(t *testing.T) {
	cli := importOracle(t)
	goWeb := buildStandaloneGoWeb(t)
	for _, mode := range []string{"folder", "webdav"} {
		for _, remoteState := range []string{"empty", "existing", "format1"} {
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
				testStandaloneFileSyncFirstJoin(t, goWeb, cli, remote, env, rustConfig, remoteState)
			})
		}
	}
}

func testStandaloneFileSyncFirstJoin(t *testing.T, goWeb, cli, remote string, env map[string]string, rustConfig []string, remoteState string) {
	t.Helper()
	existing := remoteState != "empty"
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

	var goID, rustID, goDevice string
	const rustTitle = "Task published by Rust before Go joined"
	var initialNote string
	var format1Files map[string][]byte
	if existing {
		rust(rustDir, rustConfig...)
		rustID = strings.TrimSpace(rust(rustDir, "add", rustTitle))
		rust(rustDir, "sync")
		original, originalMarker = assertHeaders()
		if remoteState == "format1" {
			initialNote = "Note from the format 1 log"
			rust(rustDir, "note", rustID, initialNote)
			rust(rustDir, "sync")
			format1Files = writeFormat1Fixture(t, remote, original)
		}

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
		assertTask(process, session, rustID, rustTitle, initialNote)
		assertTask(process, session, goID, goTitle, "")
		for name, want := range format1Files {
			if got := folderTestRead(t, name); !bytes.Equal(got, want) {
				t.Fatalf("format 1 file changed during the upgrade: %s", name)
			}
		}
		if format1Files != nil {
			logs, err := filepath.Glob(filepath.Join(remote, "lists/log/*.jsonl"))
			if err != nil {
				t.Fatal(err)
			}
			if len(logs) != 2 {
				t.Fatalf("expected the old Rust log and a new Go log, got %v", logs)
			}
			for _, name := range logs {
				if _, old := format1Files[name]; old {
					continue
				}
				device, _, ok := parseFolderBatchName(filepath.Base(name))
				if !ok {
					t.Fatalf("invalid Go log name %s", name)
				}
				goDevice = device
				var header struct {
					Version int `json:"v"`
				}
				line, _, _ := bytes.Cut(folderTestRead(t, name), []byte("\n"))
				if err := json.Unmarshal(line, &header); err != nil || header.Version != 2 {
					t.Fatalf("new log header: %s (%v)", line, err)
				}
			}
		}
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

	goNote := "Note edited by Go after restart"
	if goDevice != "" {
		goNote += strings.Repeat("x", 17<<10) // Cross the initial compaction threshold (S45).
	}
	var edited struct{ OK bool }
	call(process, session, `{"op":"setNotes","id":`+strconv.Quote(taskID)+`,"value":`+strconv.Quote(goNote)+`}`, &edited)
	if !edited.OK {
		t.Fatalf("setNotes did not report success: %+v", edited)
	}
	syncGo()
	if goDevice != "" {
		snapshots, err := filepath.Glob(filepath.Join(remote, "lists/snap", goDevice+"-*.jsonl"))
		if err != nil || len(snapshots) != 1 {
			t.Fatalf("expected one Go snapshot, got %v (%v)", snapshots, err)
		}
		if !bytes.HasPrefix(folderTestRead(t, snapshots[0]), []byte{0x1f, 0x8b}) {
			t.Fatal("Go wrote an uncompressed snapshot after the upgrade")
		}
	}
	rust(rustDir, "sync")
	if got := strings.TrimSpace(rust(rustDir, "note", taskID)); got != strconv.Quote(goNote) {
		t.Fatal("Rust did not receive the note edited by Go after restart")
	}
	assertUnchangedHeaders()
}

// Model a format 1 vault using the snapshot and log published by Rust.
func writeFormat1Fixture(t *testing.T, remote string, current []byte) map[string][]byte {
	t.Helper()
	root := filepath.Join(remote, "lists")
	logs, err := filepath.Glob(filepath.Join(root, "log/*.jsonl"))
	if err != nil || len(logs) != 1 {
		t.Fatalf("expected one Rust log, got %v (%v)", logs, err)
	}
	snapshots, err := filepath.Glob(filepath.Join(root, "snap/*.jsonl"))
	if err != nil || len(snapshots) != 1 {
		t.Fatalf("expected one Rust snapshot, got %v (%v)", snapshots, err)
	}
	compressed, err := gzip.NewReader(bytes.NewReader(folderTestRead(t, snapshots[0])))
	if err != nil {
		t.Fatal(err)
	}
	defer compressed.Close()
	snapshot, err := io.ReadAll(compressed)
	if err != nil {
		t.Fatal(err)
	}
	write := func(name string, body []byte) {
		t.Helper()
		if err := os.WriteFile(name, body, 0600); err != nil {
			t.Fatal(err)
		}
	}
	bodies := map[string][]byte{
		snapshots[0]: bytes.Replace(snapshot, []byte(`"v":2`), []byte(`"v":1`), 1),
		logs[0]:      bytes.Replace(folderTestRead(t, logs[0]), []byte(`"v":2`), []byte(`"v":1`), 1),
	}
	for name, body := range bodies {
		write(name, body)
	}
	write(filepath.Join(root, "vault.json"), bytes.Replace(current, []byte(`"format":2`), []byte(`"format":1`), 1))
	return bodies
}
