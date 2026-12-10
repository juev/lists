package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"math"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/juev/lists/web/internal/store"
)

const limitFixtureMiB = 1 << 20

// TestStandaloneAttachmentLimitsMatchRust boots the compiled Go server and the
// Rust oracle on separate copies of the same fixture store. Each server reads
// the limit variables itself; neither sees the other's meta handoff. The copies
// start with sentinel meta values so the test also shows which value wins.
func TestStandaloneAttachmentLimitsMatchRust(t *testing.T) {
	cli := os.Getenv("LISTS_RUST_READER")
	if cli == "" {
		t.Skip("set LISTS_RUST_READER to the baseline lists example")
	}
	if os.Getenv("LISTS_RUST_WEB") == "" {
		t.Skip("set LISTS_RUST_WEB to the baseline lists-web executable")
	}
	goWeb := buildStandaloneGoWeb(t)

	base := t.TempDir()
	out, err := exec.CommandContext(t.Context(), cli, base, "add", "Limit fixture task").CombinedOutput()
	if err != nil {
		t.Fatalf("seed limit fixture: %v: %s", err, out)
	}
	task := strings.TrimSpace(string(out))
	if task == "" {
		t.Fatalf("seed limit fixture returned no task id: %q", out)
	}
	seedStoredLimits(t, base, 123, 456)
	if file, task := storedAttachmentLimits(t, base); file != "123" || task != "456" {
		t.Fatalf("seeded limits = %q/%q, want 123/456", file, task)
	}

	type limitCase struct {
		name     string
		env      map[string]string
		wantFile uint64
		wantTask uint64
		// probe runs 1 MiB declared/chunked/boundary uploads on both servers.
		probe bool
		// unlimited checks that a 1 MiB + 1 file is accepted (zero means no limit).
		unlimited bool
	}
	cases := []limitCase{
		{name: "omitted", wantFile: 512 << 20, wantTask: 2 << 30},
		{name: "empty", env: map[string]string{"LISTS_MAX_FILE_MB": "", "LISTS_MAX_TASK_MB": ""}, wantFile: 512 << 20, wantTask: 2 << 30},
		{name: "invalid", env: map[string]string{"LISTS_MAX_FILE_MB": "12x", "LISTS_MAX_TASK_MB": " 1"}, wantFile: 512 << 20, wantTask: 2 << 30},
		{name: "zero", env: map[string]string{"LISTS_MAX_FILE_MB": "0", "LISTS_MAX_TASK_MB": "0"}, wantFile: 0, wantTask: 0, unlimited: true},
		{name: "one_mebibyte", env: map[string]string{"LISTS_MAX_FILE_MB": "1", "LISTS_MAX_TASK_MB": "1"}, wantFile: 1 << 20, wantTask: 1 << 20, probe: true},
		{name: "plus_sign", env: map[string]string{"LISTS_MAX_FILE_MB": "+1", "LISTS_MAX_TASK_MB": "+1"}, wantFile: 1 << 20, wantTask: 1 << 20, probe: true},
		{name: "one_variable", env: map[string]string{"LISTS_MAX_FILE_MB": "1"}, wantFile: 1 << 20, wantTask: 2 << 30},
		{name: "saturates", env: map[string]string{"LISTS_MAX_FILE_MB": "17592186044416", "LISTS_MAX_TASK_MB": "17592186044416"}, wantFile: math.MaxUint64, wantTask: math.MaxUint64},
		{name: "beyond_u64", env: map[string]string{"LISTS_MAX_FILE_MB": "18446744073709551616", "LISTS_MAX_TASK_MB": "-1"}, wantFile: 512 << 20, wantTask: 2 << 30},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			goDir := copyFixture(t, base)
			rustDir := copyFixture(t, base)

			goCtx, goBase, cookie := startStandaloneGo(t, goWeb, goDir, tc.env)
			rustCtx, rustBase := rustUploadServer(t, rustDir, tc.env)

			wantFile := strconv.FormatUint(tc.wantFile, 10)
			wantTask := strconv.FormatUint(tc.wantTask, 10)
			checkStoredLimits(t, "Rust", rustDir, wantFile, wantTask)
			checkStoredLimits(t, "Go", goDir, wantFile, wantTask)

			if tc.unlimited {
				body := bytes.Repeat([]byte("a"), limitFixtureMiB+1)
				if status, text := uploadOverHTTP(t, goCtx, goBase, cookie, task, "file.bin", body, false); status != 200 {
					t.Fatalf("Go unlimited upload: HTTP %d %s", status, text)
				}
				if status, text := uploadOverHTTP(t, rustCtx, rustBase, nil, task, "file.bin", body, false); status != 200 {
					t.Fatalf("Rust unlimited upload: HTTP %d %s", status, text)
				}
			}
			if tc.probe {
				probeLimit(t, goCtx, goBase, cookie, rustCtx, rustBase, task, limitFixtureMiB)
			}
			if !tc.unlimited && !tc.probe {
				if status, text := uploadOverHTTP(t, goCtx, goBase, cookie, task, "file.bin", []byte("ok"), false); status != 200 {
					t.Fatalf("Go small upload: HTTP %d %s", status, text)
				}
				if status, text := uploadOverHTTP(t, rustCtx, rustBase, nil, task, "file.bin", []byte("ok"), false); status != 200 {
					t.Fatalf("Rust small upload: HTTP %d %s", status, text)
				}
			}
		})
	}
}

func probeLimit(t *testing.T, goCtx context.Context, goBase string, cookie *http.Cookie, rustCtx context.Context, rustBase, task string, limit int) {
	t.Helper()
	over := bytes.Repeat([]byte("a"), limit+1)
	exact := bytes.Repeat([]byte("a"), limit)
	for _, chunked := range []bool{false, true} {
		kind := "declared"
		if chunked {
			kind = "chunked"
		}
		goStatus, goBody := uploadOverHTTP(t, goCtx, goBase, cookie, task, "file.bin", over, chunked)
		rustStatus, rustBody := uploadOverHTTP(t, rustCtx, rustBase, nil, task, "file.bin", over, chunked)
		if goStatus != 413 || rustStatus != 413 {
			t.Fatalf("%s over-limit status: Go %d, Rust %d", kind, goStatus, rustStatus)
		}
		if goBody != rustBody {
			t.Fatalf("%s over-limit body differs:\nGo:   %s\nRust: %s", kind, goBody, rustBody)
		}
	}
	second := make([]string, 0, 2)
	for _, side := range []struct {
		name   string
		ctx    context.Context
		base   string
		cookie *http.Cookie
	}{
		{"Go", goCtx, goBase, cookie},
		{"Rust", rustCtx, rustBase, nil},
	} {
		if status, text := uploadOverHTTP(t, side.ctx, side.base, side.cookie, task, "file.bin", exact, false); status != 200 {
			t.Fatalf("%s upload at the cap: HTTP %d %s", side.name, status, text)
		}
		status, text := uploadOverHTTP(t, side.ctx, side.base, side.cookie, task, "file.bin", exact, false)
		if status != 413 {
			t.Fatalf("%s second upload over the task cap: HTTP %d %s", side.name, status, text)
		}
		second = append(second, text)
	}
	if second[0] != second[1] {
		t.Fatalf("task-cap body differs:\nGo:   %s\nRust: %s", second[0], second[1])
	}
}

func uploadOverHTTP(t *testing.T, ctx context.Context, base string, cookie *http.Cookie, task, name string, body []byte, chunked bool) (int, string) {
	t.Helper()
	req, err := http.NewRequestWithContext(ctx, "POST", base+"/api/upload?task="+url.QueryEscape(task)+"&name="+url.QueryEscape(name), bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	if chunked {
		req.ContentLength = -1
	}
	if cookie != nil {
		req.AddCookie(cookie)
	}
	req.Header.Set("X-Lists", "1")
	client := &http.Client{Transport: &http.Transport{}}
	defer client.CloseIdleConnections()
	res, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatal(err)
	}
	return res.StatusCode, strings.TrimSpace(string(raw))
}

func startStandaloneGo(t *testing.T, binary, dir string, extraEnv map[string]string) (context.Context, string, *http.Cookie) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	t.Cleanup(cancel)
	env := standaloneLimitEnv(dir, extraEnv)
	cmd := exec.CommandContext(ctx, binary)
	cmd.Env = env
	cmd.Stderr = os.Stderr
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { cancel(); _ = cmd.Wait() })
	scanner := bufio.NewScanner(stdout)
	if !scanner.Scan() {
		t.Fatalf("Go server did not announce its address: %v", scanner.Err())
	}
	port, ok := strings.CutPrefix(scanner.Text(), "lists-web: http://127.0.0.1:")
	if !ok {
		t.Fatalf("unexpected Go listener: %q", scanner.Text())
	}
	base := "http://127.0.0.1:" + port
	body, err := json.Marshal(map[string]string{"password": "fixture-only"})
	if err != nil {
		t.Fatal(err)
	}
	req, err := http.NewRequestWithContext(ctx, "POST", base+"/api/login", bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	client := &http.Client{Transport: &http.Transport{}}
	defer client.CloseIdleConnections()
	res, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	cookies := res.Cookies()
	if res.StatusCode != 200 || len(cookies) != 1 {
		t.Fatalf("Go login: HTTP %d, %d cookies", res.StatusCode, len(cookies))
	}
	return ctx, base, cookies[0]
}

func buildStandaloneGoWeb(t *testing.T) string {
	t.Helper()
	binary := filepath.Join(t.TempDir(), "lists-web-go")
	cmd := exec.Command("go", "build", "-trimpath", "-o", binary, ".")
	cmd.Env = append(envWithout(os.Environ(), "CGO_ENABLED"), "CGO_ENABLED=0")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("build standalone Go server: %v: %s", err, out)
	}
	return binary
}

func envWithout(env []string, keys ...string) []string {
	out := make([]string, 0, len(env))
	for _, entry := range env {
		drop := false
		for _, key := range keys {
			if strings.HasPrefix(entry, key+"=") {
				drop = true
				break
			}
		}
		if !drop {
			out = append(out, entry)
		}
	}
	return out
}

func copyFixture(t *testing.T, src string) string {
	t.Helper()
	dst := t.TempDir()
	err := filepath.WalkDir(src, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(src, path)
		if err != nil {
			return err
		}
		target := filepath.Join(dst, rel)
		if entry.IsDir() {
			return os.MkdirAll(target, 0o700)
		}
		if !entry.Type().IsRegular() {
			return fmt.Errorf("fixture holds a non-regular file: %s", path)
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		return os.WriteFile(target, data, info.Mode().Perm())
	})
	if err != nil {
		t.Fatal(err)
	}
	return dst
}

func seedStoredLimits(t *testing.T, dir string, file, task uint64) {
	t.Helper()
	db, err := openExistingStore(t.Context(), dir)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, entry := range []struct {
		key   string
		value uint64
	}{{"max_file_bytes", file}, {"max_task_bytes", task}} {
		if _, err := db.ExecContext(t.Context(),
			`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
			entry.key, strconv.FormatUint(entry.value, 10)); err != nil {
			t.Fatal(err)
		}
	}
}

func storedAttachmentLimits(t *testing.T, dir string) (file, task string) {
	t.Helper()
	db, err := openExistingStore(t.Context(), dir)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err := db.QueryRowContext(t.Context(), `SELECT
		coalesce((SELECT value FROM meta WHERE key='max_file_bytes'), ''),
		coalesce((SELECT value FROM meta WHERE key='max_task_bytes'), '')`).Scan(&file, &task); err != nil {
		t.Fatal(err)
	}
	return file, task
}

func checkStoredLimits(t *testing.T, side, dir, wantFile, wantTask string) {
	t.Helper()
	file, task := storedAttachmentLimits(t, dir)
	if file != wantFile || task != wantTask {
		t.Fatalf("%s stored limits = %q/%q, want %s/%s", side, file, task, wantFile, wantTask)
	}
}

// fixtureLimits are the limits of a store that has chosen none of its own.
func fixtureLimits() store.Limits {
	return store.Limits{MaxFile: store.DefaultMaxFile, MaxTask: store.DefaultMaxTask}
}

// pinnedLimitFixture returns a disposable fixture store holding one task. The
// store is made by the Rust reader, so it has the schema this server writes.
func pinnedLimitFixture(t *testing.T) (dir, task string) {
	t.Helper()
	cli := os.Getenv("LISTS_RUST_READER")
	if cli == "" {
		t.Skip("set LISTS_RUST_READER to the baseline lists example")
	}
	base := t.TempDir()
	out, err := exec.CommandContext(t.Context(), cli, base, "add", "Pinned limit task").CombinedOutput()
	if err != nil {
		t.Fatalf("seed pinned limit fixture: %v: %s", err, out)
	}
	task = strings.TrimSpace(string(out))
	if task == "" {
		t.Fatalf("seed pinned limit fixture returned no task id: %q", out)
	}
	return base, task
}

// standaloneLimitEnv is what a standalone fixture server is started with.
func standaloneLimitEnv(dir string, extraEnv map[string]string) []string {
	env := []string{"LISTS_WEB_LISTEN=127.0.0.1:0", "LISTS_WEB_DATA=" + dir, "LISTS_WEB_PASSWORD=fixture-only"}
	for key, value := range extraEnv {
		env = append(env, key+"="+value)
	}
	return env
}

// runStandaloneGoExit runs a fixture server that must refuse its store and
// leave: it returns once the process ends, and fails while it is still serving.
func runStandaloneGoExit(t *testing.T, binary, dir string, extraEnv map[string]string) (string, error) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, binary)
	cmd.Env = standaloneLimitEnv(dir, extraEnv)
	var out strings.Builder
	cmd.Stdout = &out
	cmd.Stderr = &out
	err := cmd.Run()
	if ctx.Err() != nil {
		t.Fatalf("server did not refuse the store and is still serving: %s", out.String())
	}
	return out.String(), err
}

// execStoreSQL changes the fixture store directly, as an earlier writer would.
func execStoreSQL(t *testing.T, dir string, statements ...string) {
	t.Helper()
	db, err := openExistingStore(t.Context(), dir)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, statement := range statements {
		if _, err := db.ExecContext(t.Context(), statement); err != nil {
			t.Fatalf("%s: %v", statement, err)
		}
	}
}

// TestStandaloneLimitsStayPinned boots a second server, with no limits, on the
// one disposable store the first server is serving. The second writes its pair
// into the shared meta, as another process does when it opens the store; the
// first must keep enforcing the 1 MiB caps it pinned when it started, as the
// Rust oracle does under the same ordering on its own copy.
func TestStandaloneLimitsStayPinned(t *testing.T) {
	if os.Getenv("LISTS_RUST_WEB") == "" {
		t.Skip("set LISTS_RUST_WEB to the baseline lists-web executable")
	}
	base, task := pinnedLimitFixture(t)
	goWeb := buildStandaloneGoWeb(t)
	goDir := copyFixture(t, base)
	rustDir := copyFixture(t, base)
	over := bytes.Repeat([]byte("a"), limitFixtureMiB+1)
	capped := map[string]string{"LISTS_MAX_FILE_MB": "1", "LISTS_MAX_TASK_MB": "1"}
	unlimited := map[string]string{"LISTS_MAX_FILE_MB": "0", "LISTS_MAX_TASK_MB": "0"}

	// The first process takes 1 MiB caps and enforces them from the start.
	goFirstCtx, goFirstBase, goFirstCookie := startStandaloneGo(t, goWeb, goDir, capped)
	goFirstStatus, goFirstText := uploadOverHTTP(t, goFirstCtx, goFirstBase, goFirstCookie, task, "file.bin", over, false)
	if goFirstStatus != http.StatusRequestEntityTooLarge {
		t.Fatalf("first Go server before the second started: HTTP %d %s", goFirstStatus, goFirstText)
	}

	// A second process with no limits writes 0/0 into the same store.
	goSecondCtx, goSecondBase, goSecondCookie := startStandaloneGo(t, goWeb, goDir, unlimited)
	checkStoredLimits(t, "Go second", goDir, "0", "0")

	// The first process still refuses the same body; the second takes it.
	if status, text := uploadOverHTTP(t, goFirstCtx, goFirstBase, goFirstCookie, task, "file.bin", over, false); status != http.StatusRequestEntityTooLarge {
		t.Fatalf("first Go server after the second wrote 0/0: HTTP %d %s", status, text)
	} else if text != goFirstText {
		t.Fatalf("first Go refusal changed to %s, want %s", text, goFirstText)
	}
	if status, text := uploadOverHTTP(t, goSecondCtx, goSecondBase, goSecondCookie, task, "file.bin", over, false); status != http.StatusOK {
		t.Fatalf("second Go server with no limits: HTTP %d %s", status, text)
	}

	// The Rust oracle behaves the same way on its own copy of the fixture.
	rustFirstCtx, rustFirstBase := rustUploadServer(t, rustDir, capped)
	rustFirstStatus, rustFirstText := rustUploadBody(t, rustFirstCtx, rustFirstBase, task, "file.bin", over)
	if rustFirstStatus != http.StatusRequestEntityTooLarge {
		t.Fatalf("first Rust server before the second started: HTTP %d %s", rustFirstStatus, rustFirstText)
	}
	if rustFirstText != goFirstText {
		t.Fatalf("refusal text differs before the second started:\nGo:   %s\nRust: %s", goFirstText, rustFirstText)
	}
	rustSecondCtx, rustSecondBase := rustUploadServer(t, rustDir, unlimited)
	checkStoredLimits(t, "Rust second", rustDir, "0", "0")
	if status, text := uploadOverHTTP(t, rustSecondCtx, rustSecondBase, nil, task, "file.bin", over, false); status != http.StatusOK {
		t.Fatalf("second Rust server with no limits: HTTP %d %s", status, text)
	}
	if status, text := rustUploadBody(t, rustFirstCtx, rustFirstBase, task, "file.bin", over); status != http.StatusRequestEntityTooLarge {
		t.Fatalf("first Rust server after the second wrote 0/0: HTTP %d %s", status, text)
	}
}

// TestStandaloneLimitsRefuseUnsupportedSchema starts the server on a store whose
// schema this server does not write: it must refuse to start and leave both
// limit keys as they were instead of writing them into a foreign schema.
func TestStandaloneLimitsRefuseUnsupportedSchema(t *testing.T) {
	base, _ := pinnedLimitFixture(t)
	dir := copyFixture(t, base)
	seedStoredLimits(t, dir, 11, 22)
	execStoreSQL(t, dir, `UPDATE meta SET value='999' WHERE key='schema_version'`)
	goWeb := buildStandaloneGoWeb(t)
	out, err := runStandaloneGoExit(t, goWeb, dir, map[string]string{"LISTS_MAX_FILE_MB": "1", "LISTS_MAX_TASK_MB": "1"})
	if err == nil {
		t.Fatalf("server accepted a schema it does not write: %s", out)
	}
	if !strings.Contains(out, "unsupported data schema") {
		t.Fatalf("startup refusal = %s", out)
	}
	checkStoredLimits(t, "Go", dir, "11", "22")
}

// TestStandaloneLimitsKeepBothKeysOnFailure fails the second limit upsert with
// a fixture trigger: the first key must not survive the failed transaction.
func TestStandaloneLimitsKeepBothKeysOnFailure(t *testing.T) {
	base, _ := pinnedLimitFixture(t)
	dir := copyFixture(t, base)
	seedStoredLimits(t, dir, 11, 22)
	execStoreSQL(t, dir, `CREATE TRIGGER fail_task_limit BEFORE UPDATE ON meta
		WHEN NEW.key='max_task_bytes' BEGIN SELECT RAISE(ABORT, 'injected limit failure'); END`)
	goWeb := buildStandaloneGoWeb(t)
	if out, err := runStandaloneGoExit(t, goWeb, dir, map[string]string{"LISTS_MAX_FILE_MB": "1", "LISTS_MAX_TASK_MB": "1"}); err == nil {
		t.Fatalf("server started though the limit write failed: %s", out)
	}
	checkStoredLimits(t, "Go", dir, "11", "22")
}
