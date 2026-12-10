package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestStandaloneSyncInterop(t *testing.T) {
	cli := importOracle(t)
	goWeb := buildStandaloneGoWeb(t)
	for _, mode := range []string{"folder", "webdav", "caldav"} {
		t.Run(mode, func(t *testing.T) {
			env := map[string]string{"LISTS_SYNC": mode}
			remote := t.TempDir()
			config := []string{mode, remote}
			if mode == "folder" {
				env["LISTS_SYNC_PATH"] = remote
			} else {
				dav := os.Getenv("LISTS_RUST_WEBDAV")
				if dav == "" {
					t.Skip("set LISTS_RUST_WEBDAV to the compiled Rust WebDAV example")
				}
				if err := os.Mkdir(filepath.Join(remote, "collection"), 0700); err != nil {
					t.Fatal(err)
				}
				address := startRustWebDAV(t, dav, remote).String() + "/collection/"
				env["LISTS_SYNC_URL"] = address
				env["LISTS_SYNC_USER"] = "user"
				env["LISTS_SYNC_PASSWORD"] = "secret"
				config = []string{mode, address, "user"}
			}
			testStandaloneSyncInterop(t, goWeb, cli, env, config)
		})
	}
	t.Run("encrypted-folder", func(t *testing.T) {
		testStandaloneEncryptedFolder(t, goWeb, cli)
	})
}

func standaloneSyncRust(t *testing.T, cli, password, passphrase string) func(string, ...string) string {
	t.Helper()
	return func(dir string, args ...string) string {
		t.Helper()
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, cli, append([]string{dir}, args...)...)
		// The CLI reads a different variable than lists-web for the DAV password.
		cmd.Env = []string{"LISTS_PASSWORD=" + password, "LISTS_SYNC_PASSPHRASE=" + passphrase}
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("Rust %s: %v: %s", args[0], err, out)
		}
		return string(out)
	}
}

func testStandaloneSyncInterop(t *testing.T, goWeb, cli string, env map[string]string, config []string) {
	t.Helper()
	rust := standaloneSyncRust(t, cli, env["LISTS_SYNC_PASSWORD"], "")
	local, peer := t.TempDir(), t.TempDir()
	const existingTitle = "Saved by Rust before the handoff"
	existingID := strings.TrimSpace(rust(local, "add", existingTitle))
	rust(local, config...)
	rust(local, "sync")
	rust(peer, config...)
	rust(peer, "sync")
	publish := func(title string) string {
		t.Helper()
		id := strings.TrimSpace(rust(peer, "add", title))
		rust(peer, "sync")
		return id
	}
	const startupTitle = "Published before Go starts"
	startupID := publish(startupTitle)

	server := startWebProcess(t, goWeb, local, env)
	const overviewPath = "/api/overview"
	const callPath = "/api/call"
	const syncCall = `{"op":"sync"}`
	ctx := t.Context()
	if status, _ := webCall(t, ctx, server.base, http.MethodGet, overviewPath, nil, "", ""); status != http.StatusUnauthorized {
		t.Fatalf("unauthenticated overview: HTTP %d, want 401", status)
	}
	if status, _ := webCall(t, ctx, server.base, http.MethodPost, callPath, nil, "", syncCall); status != http.StatusUnauthorized {
		t.Fatalf("unauthenticated sync: HTTP %d, want 401", status)
	}
	session := webLogin(t, ctx, server.base, local)

	hasTask := func(id, title string) bool {
		t.Helper()
		path := "/api/task?id=" + url.QueryEscape(id)
		status, body := webCall(t, ctx, server.base, http.MethodGet, path, session, "", "")
		if status == http.StatusNotFound {
			return false
		}
		var reply struct {
			Task struct{ ID, Title string }
		}
		if err := json.Unmarshal(body, &reply); status != http.StatusOK || err != nil || reply.Task.ID != id || reply.Task.Title != title {
			t.Fatalf("read task %q: HTTP %d: %s (%v)", title, status, body, err)
		}
		return true
	}
	synced := func() bool {
		t.Helper()
		var reply struct {
			Sync struct {
				Configured         bool
				Pending            *int
				AttachmentsWaiting *int
				LastOK             string
				LastError          json.RawMessage
			}
		}
		status, body := webCall(t, ctx, server.base, http.MethodGet, overviewPath, session, "", "")
		if err := json.Unmarshal(body, &reply); status != http.StatusOK || err != nil || !reply.Sync.Configured ||
			reply.Sync.Pending == nil || *reply.Sync.Pending < 0 || reply.Sync.AttachmentsWaiting == nil {
			t.Fatalf("configured sync overview: HTTP %d: %s (%v)", status, body, err)
		}
		if string(reply.Sync.LastError) != "null" {
			t.Fatalf("unexpected sync error in overview: %s", reply.Sync.LastError)
		}
		// CalDAV tracks sent VTODOs separately from the dirty file-sync fields.
		ready := env["LISTS_SYNC"] == "caldav" || *reply.Sync.Pending == 0
		return ready && reply.Sync.LastOK != "" && *reply.Sync.AttachmentsWaiting == 0
	}
	if !hasTask(existingID, existingTitle) {
		t.Fatal("Go did not reopen the data initialized by Rust")
	}
	waitForStandaloneSync(t, "startup pull from Rust", func() bool {
		return synced() && hasTask(startupID, startupTitle)
	})

	var manualID string
	const manualTitle = "Pulled by the manual sync request"
	if env["LISTS_SYNC"] == "folder" {
		// The folder watcher can win a race with a manual pull. Verify its
		// own pass here: this task did not exist during startup.
		const watchedTitle = "Published into the folder after Go starts"
		watchedID := publish(watchedTitle)
		waitForStandaloneSync(t, "folder watcher pull from Rust", func() bool {
			return hasTask(watchedID, watchedTitle) && synced()
		})
	} else {
		// DAV has no folder watcher. Without a local edit the next scheduled
		// attempt is a minute away, so this pull belongs to the manual call.
		manualID = publish(manualTitle)
	}
	var report struct{ Pulled, Pushed *int }
	status, body := webCall(t, ctx, server.base, http.MethodPost, callPath, session, "", syncCall)
	if err := json.Unmarshal(body, &report); status != http.StatusOK || err != nil || report.Pulled == nil || report.Pushed == nil {
		t.Fatalf("manual sync: HTTP %d: %s (%v)", status, body, err)
	}
	if manualID != "" && (*report.Pulled == 0 || !hasTask(manualID, manualTitle)) {
		t.Fatalf("manual sync did not pull the new Rust task: %s", body)
	}

	const goTitle = "Published by Go after a local edit"
	status, body = webCall(t, ctx, server.base, http.MethodPost, callPath, session, "", `{"op":"quickAdd","scope":"inbox","text":"`+goTitle+`"}`)
	var added struct{ ID, Title string }
	if err := json.Unmarshal(body, &added); status != http.StatusOK || err != nil || added.ID == "" || added.Title != goTitle {
		t.Fatalf("add a task in Go: HTTP %d: %s (%v)", status, body, err)
	}
	waitForStandaloneSync(t, "Rust peer to receive the task after the HTTP edit", func() bool {
		if !synced() {
			return false
		}
		rust(peer, "sync")
		return strings.Contains(rust(peer, "list"), "inbox\t\t"+goTitle+"\n")
	})
}

// S58/S64: a failed pass leaves local edits intact. Restarting with the right
// passphrase retries the field exchange and lets the content worker catch up.
func testStandaloneEncryptedFolder(t *testing.T, goWeb, cli string) {
	t.Helper()
	const passphrase = "folder-interop-correct-passphrase"
	const wrong = "folder-interop-wrong-passphrase"
	rust := standaloneSyncRust(t, cli, "", passphrase)
	local, peer, vault := t.TempDir(), t.TempDir(), t.TempDir()
	rust(local, "folder", vault)
	rust(local, "add", "Rust task before encryption")
	rust(local, "sync")
	rust(local, "encrypt-storage")
	rust(peer, "folder", vault)
	rust(peer, "sync")

	const remoteTitle = "Encrypted task from Rust"
	taskID := strings.TrimSpace(rust(peer, "add", remoteTitle))
	const filename = "encrypted-interop.txt"
	content := strings.Repeat("Attachment published by Rust\n", 3000)
	source := filepath.Join(t.TempDir(), filename)
	if err := os.WriteFile(source, []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
	fileID := strings.TrimSpace(rust(peer, "attach", taskID, source))
	rust(peer, "sync")

	ctx := t.Context()
	start := func(phrase string) (*webProcess, *http.Cookie) {
		t.Helper()
		process := startWebProcess(t, goWeb, local, map[string]string{
			"LISTS_SYNC": "folder", "LISTS_SYNC_PATH": vault, "LISTS_SYNC_PASSPHRASE": phrase,
		})
		return process, webLogin(t, ctx, process.base, local)
	}
	assertRedacted := func(response, text string) {
		t.Helper()
		if strings.Contains(text, passphrase) || strings.Contains(text, wrong) {
			t.Fatalf("%s exposed a sync passphrase", response)
		}
	}
	type syncStatus struct {
		Configured bool
		Pending    *int
		LastOK     string
		LastError  *string
	}
	overview := func(process *webProcess, session *http.Cookie) syncStatus {
		t.Helper()
		status, body := webCall(t, ctx, process.base, http.MethodGet, "/api/overview", session, "", "")
		assertRedacted("sync overview", string(body))
		var reply struct{ Sync syncStatus }
		if err := json.Unmarshal(body, &reply); status != http.StatusOK || err != nil || !reply.Sync.Configured || reply.Sync.Pending == nil {
			t.Fatalf("encrypted sync overview: HTTP %d: %s (%v)", status, body, err)
		}
		if reply.Sync.LastError != nil {
			assertRedacted("recorded sync error", *reply.Sync.LastError)
		}
		return reply.Sync
	}

	locked, session := start(wrong)
	const localTitle = "Go task saved while the vault is locked"
	status, _ := webCall(t, ctx, locked.base, http.MethodPost, "/api/call", session, "", `{"op":"quickAdd","scope":"inbox","text":"`+localTitle+`"}`)
	if status != http.StatusOK {
		t.Fatalf("local edit with wrong passphrase: HTTP %d", status)
	}
	status, body := webCall(t, ctx, locked.base, http.MethodPost, "/api/call", session, "", `{"op":"sync"}`)
	assertRedacted("manual sync failure", string(body))
	var refused struct{ Error string }
	if err := json.Unmarshal(body, &refused); status != http.StatusBadGateway || err != nil || refused.Error == "" {
		t.Fatalf("manual sync with wrong passphrase: HTTP %d (%v)", status, err)
	}
	assertRedacted("manual sync error", refused.Error)
	failed := overview(locked, session)
	if failed.LastError == nil || *failed.LastError != refused.Error || *failed.Pending == 0 {
		t.Fatal("manual failure was not recorded with the local edit still pending")
	}
	taskPath := "/api/task?id=" + url.QueryEscape(taskID)
	if status, _ := webCall(t, ctx, locked.base, http.MethodGet, taskPath, session, "", ""); status != http.StatusNotFound {
		t.Fatalf("encrypted peer task with wrong passphrase: HTTP %d, want 404", status)
	}
	if err := locked.stop(); err != nil {
		t.Fatal(err)
	}

	unlocked, session := start(passphrase)
	waitForStandaloneSync(t, "encrypted startup recovery and attachment download", func() bool {
		state := overview(unlocked, session)
		if state.LastError != nil || state.LastOK == "" || *state.Pending != 0 {
			return false
		}
		status, body := webCall(t, ctx, unlocked.base, http.MethodGet, taskPath, session, "", "")
		if status == http.StatusNotFound {
			return false
		}
		var reply struct {
			Task        struct{ ID, Title string }
			Attachments []struct {
				ID, Name string
				Size     int
				Present  bool
			}
		}
		if err := json.Unmarshal(body, &reply); status != http.StatusOK || err != nil ||
			reply.Task.ID != taskID || reply.Task.Title != remoteTitle || len(reply.Attachments) != 1 {
			t.Fatalf("read recovered task and attachment: HTTP %d: %s (%v)", status, body, err)
		}
		file := reply.Attachments[0]
		if file.ID != fileID || file.Name != filename || file.Size != len(content) {
			t.Fatalf("wrong attachment metadata: %+v", file)
		}
		return file.Present
	})
	if got := downloadAttachment(t, ctx, unlocked.base, session, taskID, fileID); string(got) != content {
		t.Fatalf("downloaded %d bytes; content does not match the Rust attachment", len(got))
	}
	rust(peer, "sync")
	if got := rust(peer, "list"); !strings.Contains(got, "inbox\t\t"+localTitle+"\n") {
		t.Fatal("Rust did not receive the local edit saved before recovery")
	}
}

func waitForStandaloneSync(t *testing.T, step string, ready func() bool) {
	t.Helper()
	timeout := time.NewTimer(15 * time.Second)
	defer timeout.Stop()
	poll := time.NewTicker(200 * time.Millisecond)
	defer poll.Stop()
	for !ready() {
		select {
		case <-poll.C:
		case <-timeout.C:
			t.Fatalf("timed out waiting for %s", step)
		}
	}
}
