package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

const (
	// handoffListenPrefix is the whole line a fixture server may announce.
	// Only the port is taken from it; the line itself is never printed, so a
	// stray process line cannot carry anything the server wrote into the log.
	handoffListenPrefix = "lists-web: http://127.0.0.1:"

	// handoffGrace bounds the wait after SIGTERM and handoffKill the wait after
	// a forced kill. Every join in this file ends at one of these bounds.
	handoffGrace = 10 * time.Second
	handoffKill  = 5 * time.Second

	// handoffMinuteLayout is the minute of use both servers write to
	// api-tokens.json, in UTC and without a zone suffix.
	handoffMinuteLayout = "2006-01-02T15:04"
)

// handoffPassword reads the throwaway password the shared fixture helper gives
// a standalone server from the same environment the server is started with, so
// the login cannot drift from it. It guards nothing but a loopback port.
func handoffPassword(dir string) string {
	for _, entry := range standaloneLimitEnv(dir, nil) {
		if password, ok := strings.CutPrefix(entry, "LISTS_WEB_PASSWORD="); ok {
			return password
		}
	}
	return ""
}

// handoffLoopbackBase accepts only the literal loopback address followed by a
// numeric TCP port in range. The base is rebuilt from the parsed integer, so no
// other host or port text from the process can reach a request.
func handoffLoopbackBase(line string) (string, bool) {
	text, ok := strings.CutPrefix(line, handoffListenPrefix)
	if !ok || text == "" {
		return "", false
	}
	for _, digit := range text {
		if digit < '0' || digit > '9' {
			return "", false
		}
	}
	port, err := strconv.Atoi(text)
	if err != nil || port < 1 || port > 65535 {
		return "", false
	}
	return "http://127.0.0.1:" + strconv.Itoa(port), true
}

// handoffLoopbackClient is the only client this file uses. It follows no
// redirect, uses no proxy, and bounds every exchange, so a reply can never move
// a request off the literal loopback address.
func handoffLoopbackClient(timeout time.Duration) *http.Client {
	return &http.Client{
		Transport: &http.Transport{Proxy: nil},
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
		Timeout: timeout,
	}
}

// handoffToken is a token as the interface shows it, plus the secret of a
// create reply. The secret is kept in memory only: no message of this file
// prints it or the registry that holds its hash.
type handoffToken struct {
	ID      string  `json:"id"`
	Name    string  `json:"name"`
	Scope   string  `json:"scope"`
	Created string  `json:"created"`
	Used    *string `json:"used"`
	Token   string  `json:"token"`
	Hash    string  `json:"hash"`
}

// storedToken is one entry of api-tokens.json as both servers write it.
type storedToken struct {
	ID      string  `json:"id"`
	Name    string  `json:"name"`
	Scope   string  `json:"scope"`
	Hash    string  `json:"hash"`
	Created string  `json:"created"`
	Used    *string `json:"used"`
}

// webProcess is a fixture server this test stops by hand. The sequential
// cutover must never leave two writers on one api-tokens.json, so every process
// is reaped before the next one opens the same directory; the shared helpers
// only stop their server when the test ends.
type webProcess struct {
	base   string
	cmd    *exec.Cmd
	cancel context.CancelFunc

	// watchOnce starts the one Wait this process ever has; waited is closed
	// only after that Wait returns. stop joins it with bounds instead of
	// calling Wait again.
	watchOnce sync.Once
	waited    chan struct{}

	stopOnce sync.Once
	stopErr  error
}

// startWebProcess starts one fixture server on the loopback listener it
// reports, and also stops it when the test ends, so a failure before the
// handoff leaves nothing running.
func startWebProcess(t *testing.T, binary, dir string, extraEnv map[string]string) *webProcess {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 120*time.Second)
	cmd := exec.CommandContext(ctx, binary)
	cmd.Env = standaloneLimitEnv(dir, extraEnv)
	// Server stderr is a raw process line; this test never needs it, so it is
	// discarded rather than echoed into the diagnostics.
	cmd.Stderr = io.Discard
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		cancel()
		t.Fatalf("start %s: %v", filepath.Base(binary), err)
	}
	process := &webProcess{cmd: cmd, cancel: cancel, waited: make(chan struct{})}
	// Cleanup runs after the test body, so a server that did not stop and be
	// reaped here still has to fail the test. The diagnostic names the process
	// and never echoes anything the process wrote.
	t.Cleanup(func() {
		if err := process.stop(); err != nil {
			t.Errorf("%s: cleanup did not stop and reap the final process", filepath.Base(binary))
		}
	})
	scanner := bufio.NewScanner(stdout)
	if !scanner.Scan() {
		t.Fatalf("%s did not announce its address", filepath.Base(binary))
	}
	base, ok := handoffLoopbackBase(scanner.Text())
	if !ok {
		t.Fatalf("%s did not announce a numeric loopback port", filepath.Base(binary))
	}
	process.base = base
	// Nothing else is expected on stdout; draining it keeps a server that
	// writes one more line from blocking on a full pipe.
	go func() { _, _ = io.Copy(io.Discard, stdout) }()
	// Start the single Wait only after the announced line has been read.
	process.watch()
	return process
}

// watch starts the one Wait for this process. Every stop path joins that one
// Wait; none calls Wait again.
func (p *webProcess) watch() {
	p.watchOnce.Do(func() {
		go func() {
			_ = p.cmd.Wait()
			close(p.waited)
		}()
	})
}

// stop ends the process at most once and reports the same result to every
// caller, including the cleanup registered at start.
func (p *webProcess) stop() error {
	p.stopOnce.Do(func() {
		p.stopErr = p.terminate()
	})
	return p.stopErr
}

// terminate stops the process in three bounded steps: SIGTERM, a forced kill,
// then one last bounded wait. It still runs the kill and both waits when the
// signal fails, so cleanup after a signal error does not leave a live writer.
// It returns nil only after Wait has returned, which is what lets the caller
// start the next process on the same directory.
func (p *webProcess) terminate() error {
	p.watch()
	name := filepath.Base(p.cmd.Path)
	defer p.cancel()

	// A signal error can mean the process has already exited; the bounded wait
	// below, not the error, decides whether it is gone.
	_ = p.cmd.Process.Signal(syscall.SIGTERM)
	if p.waitWithin(handoffGrace) {
		return nil
	}
	// SIGTERM was ignored or the process is stuck: force it, ask the context to
	// force it as well, and wait again before giving up.
	_ = p.cmd.Process.Kill()
	p.cancel()
	if p.waitWithin(handoffKill) {
		return nil
	}
	return fmt.Errorf("%s did not exit after SIGTERM and a forced kill", name)
}

// waitWithin reports whether the one Wait returned within d.
func (p *webProcess) waitWithin(d time.Duration) bool {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-p.waited:
		return true
	case <-timer.C:
		return false
	}
}

// webLogin signs in as the browser does, so token creation goes through the
// interface both servers serve rather than through a file this test writes.
func webLogin(t *testing.T, ctx context.Context, base, dir string) *http.Cookie {
	t.Helper()
	password := handoffPassword(dir)
	if password == "" {
		t.Fatal("the fixture environment has no password to sign in with")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, base+"/api/login",
		strings.NewReader(`{"password":"`+password+`"}`))
	if err != nil {
		t.Fatalf("login at %s: the request could not be built", base)
	}
	req.Header.Set("Content-Type", "application/json")
	client := handoffLoopbackClient(30 * time.Second)
	defer client.CloseIdleConnections()
	res, err := client.Do(req)
	if err != nil {
		t.Fatalf("login at %s: the request could not be sent", base)
	}
	defer res.Body.Close()
	_, _ = io.Copy(io.Discard, res.Body)
	cookies := res.Cookies()
	if res.StatusCode != http.StatusOK || len(cookies) != 1 {
		t.Fatalf("login at %s: HTTP %d, %d cookies", base, res.StatusCode, len(cookies))
	}
	return cookies[0]
}

// webCall sends one request with exactly one credential: a session cookie, for
// which the CSRF header is added the way the page does, or a bearer token.
func webCall(t *testing.T, ctx context.Context, base, method, path string, cookie *http.Cookie, bearer, body string) (int, []byte) {
	t.Helper()
	var reader io.Reader
	if body != "" {
		reader = strings.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, base+path, reader)
	if err != nil {
		t.Fatalf("%s %s: the request could not be built", method, path)
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	if cookie != nil {
		req.AddCookie(cookie)
		if method == http.MethodPost {
			req.Header.Set("X-Lists", "1")
		}
	}
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	client := handoffLoopbackClient(30 * time.Second)
	defer client.CloseIdleConnections()
	res, err := client.Do(req)
	if err != nil {
		t.Fatalf("%s %s: the request could not be sent", method, path)
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatalf("%s %s: reply could not be read", method, path)
	}
	return res.StatusCode, raw
}

// assertNoListener fails while a stopped server still answers on its loopback
// address: that is the visible proof the process is gone before the next one
// opens the same directory.
func assertNoListener(t *testing.T, base string) {
	t.Helper()
	client := handoffLoopbackClient(2 * time.Second)
	defer client.CloseIdleConnections()
	res, err := client.Get(base + "/healthz")
	if err == nil {
		res.Body.Close()
		t.Fatalf("a stopped fixture server still answers at %s", base)
	}
}

// listTokens reads the token list the page shows. R150: it holds metadata only.
func listTokens(t *testing.T, ctx context.Context, base string, cookie *http.Cookie) []handoffToken {
	t.Helper()
	status, body := webCall(t, ctx, base, http.MethodGet, "/api/tokens", cookie, "", "")
	if status != http.StatusOK {
		t.Fatalf("list tokens at %s: HTTP %d", base, status)
	}
	var rows []handoffToken
	if err := json.Unmarshal(body, &rows); err != nil {
		t.Fatalf("list tokens at %s: the reply is not a token list", base)
	}
	for i, row := range rows {
		if row.Token != "" || row.Hash != "" {
			t.Fatalf("listed token %d carries a secret or its hash", i)
		}
	}
	return rows
}

// expectIssued checks a create reply: the secret is shown once, with the token
// prefix and 64 hex digits, and a new token has no minute of use yet.
func expectIssued(t *testing.T, side, body string) handoffToken {
	t.Helper()
	var issued handoffToken
	if err := json.Unmarshal([]byte(body), &issued); err != nil {
		t.Fatalf("%s: the create reply is not a token", side)
	}
	if issued.ID == "" || issued.Created == "" || issued.Used != nil || issued.Hash != "" {
		t.Fatalf("%s: created token has no id or no creation minute, or carries a minute of use or its hash", side)
	}
	if !strings.HasPrefix(issued.Token, apiTokenPrefix) || len(issued.Token) != len(apiTokenPrefix)+64 {
		t.Fatalf("%s: the secret does not have the documented shape", side)
	}
	if _, err := hex.DecodeString(strings.TrimPrefix(issued.Token, apiTokenPrefix)); err != nil {
		t.Fatalf("%s: the secret tail is not hex", side)
	}
	return issued
}

func digestOf(secret string) string {
	sum := sha256.Sum256([]byte(secret))
	return hex.EncodeToString(sum[:])
}

// readTokenRegistry returns api-tokens.json as both servers write it. It checks
// the file is owner-only and holds no secret; a failure names the shape only,
// so neither the registry nor a credential reaches the test log.
func readTokenRegistry(t *testing.T, path string, secrets ...string) []storedToken {
	t.Helper()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal("api-tokens.json is missing")
	}
	if mode := info.Mode().Perm(); mode != 0o600 {
		t.Fatalf("api-tokens.json mode %o, want 600", mode)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal("api-tokens.json cannot be read")
	}
	for _, secret := range secrets {
		if bytes.Contains(data, []byte(strings.TrimPrefix(secret, apiTokenPrefix))) {
			t.Fatal("api-tokens.json holds a token itself")
		}
	}
	var document struct {
		Tokens []storedToken `json:"tokens"`
	}
	if err := json.Unmarshal(data, &document); err != nil {
		t.Fatal("api-tokens.json is not the documented registry")
	}
	return document.Tokens
}

// expectStored finds the entry of a token a server issued and checks its id,
// name, scope and the hash of its secret. A mismatch names the field only.
func expectStored(t *testing.T, side string, entries []storedToken, issued handoffToken) storedToken {
	t.Helper()
	for _, entry := range entries {
		if entry.ID != issued.ID {
			continue
		}
		if entry.Name != issued.Name || entry.Scope != issued.Scope {
			t.Fatalf("%s: stored token changed its name or scope", side)
		}
		if entry.Hash != digestOf(issued.Token) {
			t.Fatalf("%s: stored token does not hold the hash of its secret", side)
		}
		return entry
	}
	t.Fatalf("%s: api-tokens.json has no token with the issued id", side)
	return storedToken{}
}

// handoffUsedMinute returns the minute a token that has been used carries in
// the registry. A nil check alone would accept a pointer to an empty or
// malformed string, so the value must be non-empty and parse as the on-disk
// minute both servers write.
func handoffUsedMinute(t *testing.T, side string, used *string) string {
	t.Helper()
	if used == nil || *used == "" {
		t.Fatalf("%s: the token has no stored minute of use", side)
	}
	if minute, err := time.Parse(handoffMinuteLayout, *used); err != nil || minute.Format(handoffMinuteLayout) != *used {
		t.Fatalf("%s: the stored minute of use is not a valid timestamp", side)
	}
	return *used
}

// sameTokenList reports whether two listings name the same tokens with the same
// scope and the same stored minute of use.
func sameTokenList(t *testing.T, side string, before, after []handoffToken) {
	t.Helper()
	if len(before) != len(after) {
		t.Fatalf("%s: %d tokens after the restart, %d before", side, len(after), len(before))
	}
	for i := range before {
		if after[i].ID != before[i].ID || after[i].Name != before[i].Name || after[i].Scope != before[i].Scope {
			t.Fatalf("%s: token %d changed identity across the restart", side, i)
		}
		switch {
		case before[i].Used == nil && after[i].Used == nil:
		case before[i].Used == nil || after[i].Used == nil:
			t.Fatalf("%s: token %d changed whether its minute of use is stored", side, i)
		case *before[i].Used != *after[i].Used:
			t.Fatalf("%s: token %d has another minute of use after the restart", side, i)
		}
	}
}

// tokenHandoffStore makes one disposable store with the baseline Rust reader,
// so both servers open a database this Go code did not create.
func tokenHandoffStore(t *testing.T) string {
	t.Helper()
	cli := os.Getenv("LISTS_RUST_READER")
	if cli == "" {
		t.Skip("set LISTS_RUST_READER to the baseline lists example")
	}
	dir := t.TempDir()
	// The reader's output is a raw process line; only its exit status is
	// reported, never what it wrote.
	if err := exec.CommandContext(t.Context(), cli, dir, "add", "Token handoff task").Run(); err != nil {
		t.Fatalf("seed the token handoff store: %v", err)
	}
	return dir
}

// TestStandaloneTokenRegistryHandsOverFromRustToGo is the sequential cutover:
// the baseline Rust server issues a token through its own interface and writes
// api-tokens.json, is stopped and reaped, and the standalone Go server then
// serves that same disposable directory. The credential keeps working, its
// recorded minute of use survives an actual Go process restart, and a revoke
// through the interface is effective at once and stays effective after another
// actual restart. Only one process writes the registry at any time, so the
// oracle never runs beside the Go server on the same fixture.
func TestStandaloneTokenRegistryHandsOverFromRustToGo(t *testing.T) {
	if os.Getenv("LISTS_RUST_WEB") == "" {
		t.Skip("set LISTS_RUST_WEB to the baseline lists-web executable")
	}
	dir := tokenHandoffStore(t)
	goWeb := buildStandaloneGoWeb(t)
	registry := filepath.Join(dir, apiTokenFile)
	env := map[string]string{"LISTS_SYNC": "off"}

	// Rust: the browser signs in, creates a read token, and the token
	// authorises a read but no write.
	rust := startWebProcess(t, os.Getenv("LISTS_RUST_WEB"), dir, env)
	rustCookie := webLogin(t, t.Context(), rust.base, dir)
	status, body := webCall(t, t.Context(), rust.base, http.MethodPost, "/api/tokens", rustCookie, "", `{"name":"from rust","scope":"read"}`)
	if status != http.StatusOK {
		t.Fatalf("Rust create: HTTP %d", status)
	}
	issued := expectIssued(t, "Rust", string(body))
	if issued.Name != "from rust" || issued.Scope != "read" {
		t.Fatal("Rust created a token with another name or scope")
	}
	if status, _ := webCall(t, t.Context(), rust.base, http.MethodGet, "/api/tasks?scope=all", nil, issued.Token, ""); status != http.StatusOK {
		t.Fatalf("Rust with the token it issued: HTTP %d, want 200", status)
	}
	if status, _ := webCall(t, t.Context(), rust.base, http.MethodPost, "/api/call", nil, issued.Token, `{}`); status != http.StatusForbidden {
		t.Fatalf("Rust read token writing: HTTP %d, want 403", status)
	}

	// Stop and reap Rust before Go opens the directory: one writer at a time.
	if err := rust.stop(); err != nil {
		t.Fatalf("stop the Rust server: %v", err)
	}
	assertNoListener(t, rust.base)

	// The file the Rust server left behind holds the token under its hash, at
	// the id and scope it reported, with the minute it was used.
	entries := readTokenRegistry(t, registry, issued.Token)
	if len(entries) != 1 {
		t.Fatalf("registry after the Rust write: %d tokens, want 1", len(entries))
	}
	stored := expectStored(t, "Rust", entries, issued)
	firstUse := handoffUsedMinute(t, "Rust", stored.Used)

	// Go, first process: it opens the Rust registry as it is.
	goFirst := startWebProcess(t, goWeb, dir, env)
	goFirstCookie := webLogin(t, t.Context(), goFirst.base, dir)
	rows := listTokens(t, t.Context(), goFirst.base, goFirstCookie)
	if len(rows) != 1 || rows[0].ID != issued.ID || rows[0].Name != "from rust" || rows[0].Scope != "read" {
		t.Fatalf("Go list after the handoff: %d tokens, the first is not the Rust one", len(rows))
	}
	if rows[0].Used == nil || *rows[0].Used != firstUse {
		t.Fatal("the Go server did not keep the Rust minute of use")
	}
	if status, _ := webCall(t, t.Context(), goFirst.base, http.MethodGet, "/api/tasks?scope=all", nil, issued.Token, ""); status != http.StatusOK {
		t.Fatalf("the Rust credential on Go: HTTP %d, want 200", status)
	}
	if status, _ := webCall(t, t.Context(), goFirst.base, http.MethodPost, "/api/call", nil, issued.Token, `{}`); status != http.StatusForbidden {
		t.Fatalf("the Rust read token writing on Go: HTTP %d, want 403", status)
	}

	// A Go write leaves both tokens in one compatible document.
	status, body = webCall(t, t.Context(), goFirst.base, http.MethodPost, "/api/tokens", goFirstCookie, "", `{"name":"from go","scope":"write"}`)
	if status != http.StatusOK {
		t.Fatalf("Go create: HTTP %d", status)
	}
	made := expectIssued(t, "Go", string(body))
	if made.ID == issued.ID || made.Name != "from go" || made.Scope != "write" {
		t.Fatal("Go created a token with another identity, name or scope")
	}
	if status, _ := webCall(t, t.Context(), goFirst.base, http.MethodGet, "/api/tasks?scope=all", nil, made.Token, ""); status != http.StatusOK {
		t.Fatalf("the new Go token: HTTP %d, want 200", status)
	}
	entries = readTokenRegistry(t, registry, issued.Token, made.Token)
	if len(entries) != 2 {
		t.Fatalf("registry after the Go write: %d tokens, want 2", len(entries))
	}
	rustAfterGo := expectStored(t, "Go", entries, issued)
	goAfterFirstUse := expectStored(t, "Go", entries, made)
	// The new token was used once, immediately above. Its minute must already
	// be a valid timestamp on disk, before any other write touches the
	// registry.
	rustUseOnDisk := handoffUsedMinute(t, "the Rust token after the Go process used it", rustAfterGo.Used)
	goUseOnDisk := handoffUsedMinute(t, "the new Go token immediately after its first use", goAfterFirstUse.Used)

	// Go, second process: an actual restart on the same directory keeps both
	// tokens, their scope and the minute each was last used.
	beforeRestart := listTokens(t, t.Context(), goFirst.base, goFirstCookie)
	if err := goFirst.stop(); err != nil {
		t.Fatalf("stop the first Go server: %v", err)
	}
	assertNoListener(t, goFirst.base)
	goSecond := startWebProcess(t, goWeb, dir, env)
	// Read the reopened registry before either token is used again: the
	// minutes on disk before the restart must be exactly the ones it holds now.
	entries = readTokenRegistry(t, registry, issued.Token, made.Token)
	if len(entries) != 2 {
		t.Fatalf("registry after the Go restart: %d tokens, want 2", len(entries))
	}
	rustRestarted := expectStored(t, "Go restart", entries, issued)
	goRestarted := expectStored(t, "Go restart", entries, made)
	if got := handoffUsedMinute(t, "the Rust token after the Go restart", rustRestarted.Used); got != rustUseOnDisk {
		t.Fatal("the Rust token changed its stored minute across the Go restart")
	}
	if got := handoffUsedMinute(t, "the new Go token after the Go restart", goRestarted.Used); got != goUseOnDisk {
		t.Fatal("the new Go token changed its stored minute across the Go restart")
	}
	goSecondCookie := webLogin(t, t.Context(), goSecond.base, dir)
	sameTokenList(t, "Go restart", beforeRestart, listTokens(t, t.Context(), goSecond.base, goSecondCookie))
	if status, _ := webCall(t, t.Context(), goSecond.base, http.MethodGet, "/api/tasks?scope=all", nil, issued.Token, ""); status != http.StatusOK {
		t.Fatalf("the Rust credential after the Go restart: HTTP %d, want 200", status)
	}
	if status, _ := webCall(t, t.Context(), goSecond.base, http.MethodGet, "/api/tasks?scope=all", nil, made.Token, ""); status != http.StatusOK {
		t.Fatalf("the Go credential after the Go restart: HTTP %d, want 200", status)
	}

	// A normal revoke is effective for the next request and for the file.
	status, body = webCall(t, t.Context(), goSecond.base, http.MethodPost, "/api/tokens/revoke", goSecondCookie, "", `{"id":"`+issued.ID+`"}`)
	if status != http.StatusOK || strings.TrimSpace(string(body)) != `{"known":true,"ok":true}` {
		t.Fatalf("Go revoke of the Rust token: HTTP %d", status)
	}
	if status, _ := webCall(t, t.Context(), goSecond.base, http.MethodGet, "/api/tasks?scope=all", nil, issued.Token, ""); status != http.StatusUnauthorized {
		t.Fatalf("the revoked Rust credential: HTTP %d, want 401", status)
	}
	if status, _ := webCall(t, t.Context(), goSecond.base, http.MethodGet, "/api/tasks?scope=all", nil, made.Token, ""); status != http.StatusOK {
		t.Fatalf("the other token after the revoke: HTTP %d, want 200", status)
	}
	entries = readTokenRegistry(t, registry, issued.Token, made.Token)
	if len(entries) != 1 {
		t.Fatalf("registry after the revoke: %d tokens, want 1", len(entries))
	}
	kept := expectStored(t, "Go after the revoke", entries, made)
	keptUse := handoffUsedMinute(t, "the remaining token", kept.Used)

	// Go, third process: the revoke still holds, and the remaining token keeps
	// its minute of use.
	if err := goSecond.stop(); err != nil {
		t.Fatalf("stop the second Go server: %v", err)
	}
	assertNoListener(t, goSecond.base)
	goThird := startWebProcess(t, goWeb, dir, env)
	entries = readTokenRegistry(t, registry, issued.Token, made.Token)
	if len(entries) != 1 {
		t.Fatalf("registry after another restart: %d tokens, want 1", len(entries))
	}
	keptRestarted := expectStored(t, "Go after another restart", entries, made)
	if got := handoffUsedMinute(t, "the remaining token after another restart", keptRestarted.Used); got != keptUse {
		t.Fatal("the remaining token changed its stored minute across another restart")
	}
	goThirdCookie := webLogin(t, t.Context(), goThird.base, dir)
	rows = listTokens(t, t.Context(), goThird.base, goThirdCookie)
	if len(rows) != 1 || rows[0].ID != made.ID || rows[0].Scope != "write" {
		t.Fatalf("Go list after another restart: %d tokens, the first is not the Go one", len(rows))
	}
	if rows[0].Used == nil || *rows[0].Used != keptUse {
		t.Fatal("the remaining token lost its minute of use across another restart")
	}
	if status, _ := webCall(t, t.Context(), goThird.base, http.MethodGet, "/api/tasks?scope=all", nil, issued.Token, ""); status != http.StatusUnauthorized {
		t.Fatalf("the revoked credential after another restart: HTTP %d, want 401", status)
	}
	if status, _ := webCall(t, t.Context(), goThird.base, http.MethodGet, "/api/tasks?scope=all", nil, made.Token, ""); status != http.StatusOK {
		t.Fatalf("the remaining credential after another restart: HTTP %d, want 200", status)
	}

	// The same interface revokes the other token on that third process.
	status, body = webCall(t, t.Context(), goThird.base, http.MethodPost, "/api/tokens/revoke", goThirdCookie, "", `{"id":"`+made.ID+`"}`)
	if status != http.StatusOK || strings.TrimSpace(string(body)) != `{"known":true,"ok":true}` {
		t.Fatalf("Go revoke of the Go token: HTTP %d", status)
	}
	if status, _ := webCall(t, t.Context(), goThird.base, http.MethodGet, "/api/tasks?scope=all", nil, made.Token, ""); status != http.StatusUnauthorized {
		t.Fatalf("the revoked Go credential: HTTP %d, want 401", status)
	}
	if entries := readTokenRegistry(t, registry, issued.Token, made.Token); len(entries) != 0 {
		t.Fatalf("registry after both revokes: %d tokens, want none", len(entries))
	}
}
