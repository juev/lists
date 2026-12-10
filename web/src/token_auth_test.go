package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/juev/lists/web/internal/store"
)

type tokenFixture struct {
	id      string
	name    string
	scope   string
	secret  string
	created string
	used    *string
}

func tokenFixtureEntry(t *testing.T, entry tokenFixture) map[string]any {
	t.Helper()
	sum := sha256.Sum256([]byte(entry.secret))
	return map[string]any{
		"id":      entry.id,
		"name":    entry.name,
		"scope":   entry.scope,
		"hash":    hex.EncodeToString(sum[:]),
		"created": entry.created,
		"used":    entry.used,
	}
}

func tokenFixtureJSON(t *testing.T, entries ...tokenFixture) []byte {
	t.Helper()
	list := make([]map[string]any, 0, len(entries))
	for _, entry := range entries {
		list = append(list, tokenFixtureEntry(t, entry))
	}
	data, err := json.Marshal(map[string]any{"tokens": list})
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func writeTokenFixtureFile(t *testing.T, dir string, entries ...tokenFixture) string {
	t.Helper()
	path := filepath.Join(dir, apiTokenFile)
	if err := os.WriteFile(path, tokenFixtureJSON(t, entries...), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func tokenRequest(t *testing.T, h http.Handler, method, path, secret, client string) *httptest.ResponseRecorder {
	t.Helper()
	r := httptest.NewRequest(method, path, nil)
	r.RemoteAddr = client
	if secret != "" {
		r.Header.Set("Authorization", "Bearer "+secret)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("%s %s: API response must not be cached", method, path)
	}
	return w
}

// A valid token reaches exactly the routes R151 grants it; a read token cannot
// write; session-only routes are 403 even for a write token; an unknown token
// is 401 and does not fall back to a cookie.
func TestWriteTokenAuthorizationScope(t *testing.T) {
	dir := t.TempDir()
	read := tokenFixture{id: "read-id", name: "reader", scope: "read", secret: "lists_" + strings.Repeat("a", 64), created: "2026-12-10T00:00"}
	write := tokenFixture{id: "write-id", name: "writer", scope: "write", secret: "lists_" + strings.Repeat("b", 64), created: "2026-12-10T00:00"}
	writeTokenFixtureFile(t, dir, read, write)
	h := webRoutes("test", nil, dir, "fixture-only", false, fixtureLimits())

	cases := []struct {
		name, method, path, secret string
		want                       int
	}{
		{"read overview", "GET", "/api/overview", read.secret, 503},
		{"read tasks", "GET", "/api/tasks?scope=all", read.secret, 503},
		{"read task", "GET", "/api/task?id=x", read.secret, 503},
		{"read file", "GET", "/api/file?task=x&id=y", read.secret, 503},
		{"read cannot call", "POST", "/api/call", read.secret, 403},
		{"read cannot upload", "POST", "/api/upload", read.secret, 403},
		{"write overview", "GET", "/api/overview", write.secret, 503},
		{"write call without X-Lists", "POST", "/api/call", write.secret, 503},
		{"write upload without X-Lists", "POST", "/api/upload", write.secret, 503},
		{"token cannot list tokens", "GET", "/api/tokens", write.secret, 403},
		{"token cannot revoke tokens", "POST", "/api/tokens/revoke", write.secret, 403},
		{"token cannot log out", "POST", "/api/logout", write.secret, 403},
		{"token cannot subscribe", "POST", "/api/notifications/subscribe", write.secret, 403},
		{"token cannot read notification key", "GET", "/api/notifications/key", write.secret, 403},
		{"unknown token", "GET", "/api/overview", "lists_" + strings.Repeat("c", 64), 401},
		{"empty token", "GET", "/api/overview", " ", 401},
		{"no token", "GET", "/api/overview", "", 401},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			w := tokenRequest(t, h, tc.method, tc.path, tc.secret, "192.0.2.10:1000")
			if w.Code != tc.want {
				t.Fatalf("%s %s: got HTTP %d, want %d: %s", tc.method, tc.path, w.Code, tc.want, w.Body.String())
			}
		})
	}

	// A token on the request wins over a valid browser cookie: a wrong token is
	// not downgraded to the session.
	login := httptest.NewRecorder()
	h.ServeHTTP(login, httptest.NewRequest("POST", "/api/login", strings.NewReader(`{"password":"fixture-only"}`)))
	cookies := login.Result().Cookies()
	if login.Code != 200 || len(cookies) != 1 {
		t.Fatalf("fixture login: HTTP %d, %d cookies", login.Code, len(cookies))
	}
	r := httptest.NewRequest("GET", "/api/overview", nil)
	r.AddCookie(cookies[0])
	r.Header.Set("Authorization", "Bearer "+"lists_"+strings.Repeat("d", 64))
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 401 {
		t.Fatalf("bad token with a session cookie: got %d, want 401", w.Code)
	}

	// A Bearer header that names no secret is still a credential. It must not
	// be treated as a missing header and authorised by the cookie.
	for _, header := range []string{"Bearer", "Bearer ", "bearer", "Bearer	", "Bearer unknown"} {
		t.Run("malformed "+header, func(t *testing.T) {
			r := httptest.NewRequest("GET", "/api/overview", nil)
			r.RemoteAddr = "198.51.100.10:7000"
			r.AddCookie(cookies[0])
			r.Header.Set("Authorization", header)
			w := httptest.NewRecorder()
			h.ServeHTTP(w, r)
			if w.Code != 401 {
				t.Fatalf("Authorization %q with a session cookie: got %d, want 401", header, w.Code)
			}
		})
	}

	// The scheme is matched without regard to case, as HTTP authentication
	// schemes are. A lower-case Bearer with a real token is a token, not a
	// request for the cookie path.
	r = httptest.NewRequest("GET", "/api/overview", nil)
	r.RemoteAddr = "198.51.100.11:7000"
	r.Header.Set("Authorization", "bearer "+read.secret)
	w = httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 503 {
		t.Fatalf("lower-case bearer with a real token: got %d, want 503 (authorised, no store)", w.Code)
	}
}

// R150/R151 storage: only the hash is kept, the minute of use is persisted, the
// file is readable by its owner only, and a reload sees the same token.
func TestTokenStorePersistsHashAndUsedMinute(t *testing.T) {
	dir := t.TempDir()
	secret := "lists_" + strings.Repeat("e", 64)
	path := writeTokenFixtureFile(t, dir, tokenFixture{id: "id", name: "script", scope: "read", secret: secret, created: "2026-12-10T00:00"})
	tokens, err := openAPITokens(dir)
	if err != nil {
		t.Fatal(err)
	}
	caller := tokens.check(secret)
	if caller == nil || caller.ID != "id" || caller.Scope != tokenRead || caller.Name != "script" {
		t.Fatalf("check returned %#v", caller)
	}
	if tokens.check(secret+"x") != nil || tokens.check(strings.TrimPrefix(secret, apiTokenPrefix)) != nil {
		t.Fatal("a token or its hash suffix was accepted")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(data), strings.TrimPrefix(secret, apiTokenPrefix)) {
		t.Fatal("api-tokens.json holds the token itself")
	}
	var document struct {
		Tokens []apiTokenJSON `json:"tokens"`
	}
	if err := json.Unmarshal(data, &document); err != nil {
		t.Fatal(err)
	}
	if len(document.Tokens) != 1 || document.Tokens[0].Used == nil || *document.Tokens[0].Used == "" {
		t.Fatalf("minute of use was not written: %s", data)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if mode := info.Mode().Perm(); mode != 0o600 {
		t.Fatalf("api-tokens.json mode %o, want 600", mode)
	}
	again, err := openAPITokens(dir)
	if err != nil {
		t.Fatal(err)
	}
	if again.check(secret) == nil {
		t.Fatal("token did not survive a reload")
	}
}

func TestTokenStoreRefusesMalformedFileAndReadsMissingAsEmpty(t *testing.T) {
	if tokens, err := openAPITokens(t.TempDir()); err != nil || tokens.check("lists_x") != nil {
		t.Fatalf("missing file: %#v, %v", tokens, err)
	}
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, apiTokenFile), []byte("{not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := openAPITokens(dir); err == nil {
		t.Fatal("malformed api-tokens.json was accepted")
	}
}

// The reference filters each entry: a bad field type skips that token, and a
// non-string "used" is treated as never used, while the good entries remain.
func TestTokenStoreSkipsInvalidEntries(t *testing.T) {
	dir := t.TempDir()
	secret := "lists_" + strings.Repeat("k", 64)
	sum := sha256.Sum256([]byte(secret))
	data := `{"tokens":[` +
		`{"id":1,"name":"bad","scope":"read","hash":"` + hex.EncodeToString(sum[:]) + `","created":"x"},` +
		`{"id":"bad-scope","name":"bad","scope":"admin","hash":"` + hex.EncodeToString(sum[:]) + `","created":"x"},` +
		`null,` +
		`{"id":"good","name":"ok","scope":"read","hash":"` + hex.EncodeToString(sum[:]) + `","created":"x","used":5}` +
		`]}`
	if err := os.WriteFile(filepath.Join(dir, apiTokenFile), []byte(data), 0o600); err != nil {
		t.Fatal(err)
	}
	tokens, err := openAPITokens(dir)
	if err != nil {
		t.Fatal(err)
	}
	caller := tokens.check(secret)
	if caller == nil || caller.ID != "good" || caller.Name != "ok" || caller.Scope != tokenRead {
		t.Fatalf("valid entry was not kept: %#v", caller)
	}
}

// R152: 600 requests a minute per token, then 429 with Retry-After; a wrong
// token counts as a failed sign-in, so the same client's password waits too.
func TestTokenRateLimitAndFailedTokensCountAsLogins(t *testing.T) {
	dir := t.TempDir()
	secret := "lists_" + strings.Repeat("f", 64)
	writeTokenFixtureFile(t, dir, tokenFixture{id: "limit", name: "many", scope: "read", secret: secret, created: "2026-12-10T00:00"})
	h := webRoutes("test", nil, dir, "fixture-only", false, fixtureLimits())
	const client = "192.0.2.20:2000"
	for i := 0; i < apiTokenLimit; i++ {
		if w := tokenRequest(t, h, "GET", "/api/overview", secret, client); w.Code != 503 {
			t.Fatalf("request %d: HTTP %d, want 503 (authorised, no store)", i, w.Code)
		}
	}
	w := tokenRequest(t, h, "GET", "/api/overview", secret, client)
	if w.Code != 429 || w.Header().Get("Retry-After") == "" {
		t.Fatalf("request %d: HTTP %d, Retry-After %q, want 429", apiTokenLimit+1, w.Code, w.Header().Get("Retry-After"))
	}

	const other = "192.0.2.21:2000"
	for i := 0; i < loginLimit; i++ {
		if w := tokenRequest(t, h, "GET", "/api/overview", "lists_wrong", other); w.Code != 401 {
			t.Fatalf("wrong token %d: HTTP %d, want 401", i, w.Code)
		}
	}
	if w := tokenRequest(t, h, "GET", "/api/overview", "lists_wrong", other); w.Code != 429 {
		t.Fatalf("wrong token after the limit: HTTP %d, want 429", w.Code)
	}
	login := httptest.NewRecorder()
	r := httptest.NewRequest("POST", "/api/login", strings.NewReader(`{"password":"fixture-only"}`))
	r.RemoteAddr = other
	h.ServeHTTP(login, r)
	if login.Code != 429 {
		t.Fatalf("password after wrong tokens: HTTP %d, want 429", login.Code)
	}
}

// R152/R134 accounting is bounded without evicting a client whose limit is
// still active. A failure that cannot be recorded because the ledger is full
// is reported as a refusal, so the caller cannot let that request through
// uncounted.
func TestFailedSigninAccountingIsBoundedAndFailClosed(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	ledger := newAttemptLedger(loginLimit, 2, loginWindow)
	if wait := ledger.note("alpha", now); wait != 0 {
		t.Fatalf("first failure for alpha: wait %v, want 0", wait)
	}
	if wait := ledger.note("beta", now); wait != 0 {
		t.Fatalf("first failure for beta: wait %v, want 0", wait)
	}

	// The ledger is full of active entries: a third client cannot be counted
	// and must be refused rather than admitted uncounted.
	if wait := ledger.note("gamma", now); wait != loginWindow {
		t.Fatalf("failure beyond the client bound: wait %v, want %v", wait, loginWindow)
	}
	if _, ok := ledger.entries["gamma"]; ok {
		t.Fatal("a failure that could not be recorded was stored anyway")
	}
	if len(ledger.entries) != 2 {
		t.Fatalf("entries after the bound: %d, want 2", len(ledger.entries))
	}

	// Reaching five failures still works for a remembered client, and those
	// active limits survive further refused newcomers.
	for i := 1; i < loginLimit; i++ {
		if wait := ledger.note("alpha", now); wait != 0 {
			t.Fatalf("failure %d for alpha: wait %v, want 0", i+1, wait)
		}
	}
	if wait, tooMany := ledger.refused("alpha", now); !tooMany || wait <= 0 || wait > loginWindow {
		t.Fatalf("alpha after five failures: wait %v, refused %v", wait, tooMany)
	}
	if wait := ledger.note("gamma", now.Add(30*time.Second)); wait != loginWindow {
		t.Fatalf("failure beyond the full ledger: wait %v, want %v", wait, loginWindow)
	}
	if _, tooMany := ledger.refused("alpha", now.Add(30*time.Second)); !tooMany {
		t.Fatal("a newcomer evicted alpha's active limit")
	}

	// Once the window has passed, expired entries are pruned and a new client
	// is counted again.
	if wait := ledger.note("gamma", now.Add(loginWindow)); wait != 0 {
		t.Fatalf("failure after the window: wait %v, want 0", wait)
	}
	if _, ok := ledger.entries["gamma"]; !ok {
		t.Fatal("gamma was not recorded after the window freed room")
	}
	if _, ok := ledger.entries["alpha"]; ok {
		t.Fatal("an expired entry was not pruned")
	}
	if len(ledger.entries) != 1 {
		t.Fatalf("entries after pruning: %d, want 1", len(ledger.entries))
	}

	// A successful sign-in clears its own failures.
	ledger.clear("gamma")
	if _, tooMany := ledger.refused("gamma", now.Add(loginWindow)); tooMany {
		t.Fatal("a successful sign-in did not clear its failures")
	}
}

func tokenLogin(t *testing.T, h http.Handler) *http.Cookie {
	t.Helper()
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest("POST", "/api/login", strings.NewReader(`{"password":"fixture-only"}`)))
	res := w.Result()
	res.Body.Close()
	cookies := res.Cookies()
	if w.Code != 200 || len(cookies) != 1 {
		t.Fatalf("fixture login: HTTP %d, %d cookies", w.Code, len(cookies))
	}
	return cookies[0]
}

func tokenCall(t *testing.T, h http.Handler, cookie *http.Cookie, secret, body string) *httptest.ResponseRecorder {
	t.Helper()
	r := httptest.NewRequest("POST", "/api/call", strings.NewReader(body))
	if cookie != nil {
		r.AddCookie(cookie)
		r.Header.Set("X-Lists", "1")
	}
	if secret != "" {
		r.Header.Set("Authorization", "Bearer "+secret)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

// R151: a write token creates a task without a cookie or X-Lists, and undo
// with the token takes back the token's action, not the browser's.
func TestWriteTokenCallAndUndoArePerToken(t *testing.T) {
	db, _, dir, _ := taskStore(t)
	secret := "lists_" + strings.Repeat("g", 64)
	writeTokenFixtureFile(t, dir, tokenFixture{id: "writer", name: "ярлык", scope: "write", secret: secret, created: "2026-12-10T00:00"})
	h := webRoutes("test", db, dir, "fixture-only", false, fixtureLimits())
	cookie := tokenLogin(t, h)

	if w := tokenCall(t, h, nil, secret, `{"op":"quickAdd","text":"from token","scope":"inbox"}`); w.Code != 200 {
		t.Fatalf("token quickAdd: HTTP %d: %s", w.Code, w.Body.String())
	}
	if w := tokenCall(t, h, cookie, "", `{"op":"quickAdd","text":"from browser","scope":"inbox"}`); w.Code != 200 {
		t.Fatalf("browser quickAdd: HTTP %d: %s", w.Code, w.Body.String())
	}
	if w := tokenCall(t, h, nil, secret, `{"op":"undo"}`); w.Code != 200 || !strings.Contains(w.Body.String(), `"changed":1`) {
		t.Fatalf("token undo: HTTP %d: %s", w.Code, w.Body.String())
	}
	w := tokenRequest(t, h, "GET", "/api/tasks?scope=inbox", secret, "192.0.2.30:3000")
	if w.Code != 200 {
		t.Fatalf("read after undo: HTTP %d: %s", w.Code, w.Body.String())
	}
	var rows []struct{ Title string }
	if err := json.Unmarshal(w.Body.Bytes(), &rows); err != nil {
		t.Fatal(err)
	}
	var titles []string
	for _, row := range rows {
		titles = append(titles, row.Title)
	}
	if !slices.Contains(titles, "from browser") || slices.Contains(titles, "from token") {
		t.Fatalf("token undo touched the wrong history: %#v", titles)
	}
}

// R151/R140: a write token uploads an attachment without a session; a read
// token is refused before the body is used; undo with the token removes its
// own upload.
func TestWriteTokenUploadAndReadTokenRefusal(t *testing.T) {
	db, _, dir, id := taskStore(t)
	read := "lists_" + strings.Repeat("h", 64)
	write := "lists_" + strings.Repeat("i", 64)
	writeTokenFixtureFile(t, dir,
		tokenFixture{id: "reader", name: "reader", scope: "read", secret: read, created: "2026-12-10T00:00"},
		tokenFixture{id: "writer", name: "writer", scope: "write", secret: write, created: "2026-12-10T00:00"})
	h := webRoutes("test", db, dir, "fixture-only", false, fixtureLimits())

	upload := func(secret string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("POST", "/api/upload?task="+url.QueryEscape(id)+"&name="+url.QueryEscape("token.txt"), strings.NewReader("token attachment body"))
		r.Header.Set("Authorization", "Bearer "+secret)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	if w := upload(read); w.Code != 403 {
		t.Fatalf("read token upload: HTTP %d, want 403", w.Code)
	}
	if w := upload(write); w.Code != 200 {
		t.Fatalf("write token upload: HTTP %d: %s", w.Code, w.Body.String())
	}
	_, _, files, err := store.TaskDetails(t.Context(), db, dir, id)
	if err != nil {
		t.Fatal(err)
	}
	if len(files) != 1 {
		t.Fatalf("uploaded attachments: %d, want 1", len(files))
	}
	if w := tokenCall(t, h, nil, write, `{"op":"undo"}`); w.Code != 200 || !strings.Contains(w.Body.String(), `"changed":1`) {
		t.Fatalf("token upload undo: HTTP %d: %s", w.Code, w.Body.String())
	}
	_, _, files, err = store.TaskDetails(t.Context(), db, dir, id)
	if err != nil {
		t.Fatal(err)
	}
	if len(files) != 0 {
		t.Fatalf("upload survived the token's undo: %d attachments", len(files))
	}
}

func uploadTokenAsync(h http.Handler, secret, task, name string, body *gateReader) *httptest.ResponseRecorder {
	r := httptest.NewRequest("POST", "/api/upload?task="+url.QueryEscape(task)+"&name="+url.QueryEscape(name), body)
	r.ContentLength = int64(len(body.data))
	r.Header.Set("Authorization", "Bearer "+secret)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

// A token removed while the body is still arriving must not publish a blob or
// an attachment, nor leave history for a token that no longer exists. This is
// the token counterpart of the session boundary pinned by
// TestUploadLoggedOutMidBodyCommitsNothing.
func TestUploadTokenRemovedMidBodyCommitsNothing(t *testing.T) {
	db, _, dir, task := taskStore(t)
	t.Setenv("TMPDIR", t.TempDir())
	secret := "lists_" + strings.Repeat("j", 64)
	writeTokenFixtureFile(t, dir, tokenFixture{id: "revoked", name: "short-lived", scope: "write", secret: secret, created: "2026-12-10T00:00"})
	tokens, err := openAPITokens(dir)
	if err != nil {
		t.Fatal(err)
	}
	h := webRoutesWithTokens("test", db, dir, webAuthConfig{password: "fixture-only"}, fixtureLimits(), tokens, nil, nil, nil)
	body := []byte(uploadPDF)
	gate := &gateReader{data: body, started: make(chan struct{}), release: make(chan struct{})}
	uploaded := make(chan *httptest.ResponseRecorder, 1)
	go func() { uploaded <- uploadTokenAsync(h, secret, task, "late.pdf", gate) }()
	awaitSignal(t, gate.started, "upload never read the body")

	tokens.mu.Lock()
	tokens.list = nil
	tokens.mu.Unlock()
	close(gate.release)

	late := awaitReply(t, uploaded, "upload did not finish after the token was removed")
	if late.Code != http.StatusUnauthorized {
		t.Fatalf("upload after token removal: HTTP %d %s, want 401", late.Code, late.Body.String())
	}
	if files := blobFiles(t, dir); len(files) != 0 {
		t.Fatalf("a rejected upload left blobs: %v", files)
	}
	if rows := attachmentRows(t, t.Context(), db, task); rows != 0 {
		t.Fatalf("rejected upload committed %d attachment rows", rows)
	}
}

// Exactly one Authorization header is interpreted. More than one is ambiguous
// and is refused instead of picking a value, and ambiguity is not resolved by
// falling back to a session cookie.
func TestAuthorizationHeaderAmbiguityIsRefused(t *testing.T) {
	dir := t.TempDir()
	read := tokenFixture{id: "read-id", name: "reader", scope: "read", secret: "lists_" + strings.Repeat("m", 64), created: "2026-12-10T00:00"}
	writeTokenFixtureFile(t, dir, read)
	h := webRoutes("test", nil, dir, "fixture-only", false, fixtureLimits())

	r := httptest.NewRequest("GET", "/api/overview", nil)
	r.Header.Add("Authorization", "Bearer "+read.secret)
	r.Header.Add("Authorization", "Bearer "+"lists_"+strings.Repeat("n", 64))
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 400 {
		t.Fatalf("two Authorization headers: HTTP %d, want 400", w.Code)
	}

	cookie := tokenLogin(t, h)
	r = httptest.NewRequest("GET", "/api/overview", nil)
	r.AddCookie(cookie)
	r.Header.Add("Authorization", "Bearer "+read.secret)
	r.Header.Add("Authorization", "Bearer "+read.secret)
	w = httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 400 {
		t.Fatalf("two Authorization headers with a session: HTTP %d, want 400", w.Code)
	}

	// A single non-Bearer header is not a token; the reference leaves the
	// request on the cookie path, so a live session still answers.
	r = httptest.NewRequest("GET", "/api/overview", nil)
	r.AddCookie(cookie)
	r.Header.Set("Authorization", "Basic "+read.secret)
	w = httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 503 {
		t.Fatalf("single non-Bearer header with a session: HTTP %d, want 503 (authorised, no store)", w.Code)
	}

	// A second credential folded after a non-Bearer scheme is ambiguous even
	// without a comma. It must not be resolved by scheme order or by falling
	// back to the live session.
	for _, value := range []string{"Basic abc Bearer " + read.secret, "Basic abc def"} {
		r = httptest.NewRequest("GET", "/api/overview", nil)
		r.AddCookie(cookie)
		r.Header.Set("Authorization", value)
		w = httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != http.StatusBadRequest {
			t.Fatalf("ambiguous non-Bearer header %q with a session: HTTP %d, want 400", value, w.Code)
		}
	}
}

// A token narrowed to read while the body is arriving must not publish either.
// The token is still valid, so the refusal is a scope denial (403), not the
// 401 used for a revoked or unknown token.
func TestUploadTokenNarrowedMidBodyCommitsNothing(t *testing.T) {
	db, _, dir, task := taskStore(t)
	t.Setenv("TMPDIR", t.TempDir())
	secret := "lists_" + strings.Repeat("s", 64)
	writeTokenFixtureFile(t, dir, tokenFixture{id: "narrowed", name: "writer", scope: "write", secret: secret, created: "2026-12-10T00:00"})
	tokens, err := openAPITokens(dir)
	if err != nil {
		t.Fatal(err)
	}
	h := webRoutesWithTokens("test", db, dir, webAuthConfig{password: "fixture-only"}, fixtureLimits(), tokens, nil, nil, nil)
	body := []byte(uploadPDF)
	gate := &gateReader{data: body, started: make(chan struct{}), release: make(chan struct{})}
	uploaded := make(chan *httptest.ResponseRecorder, 1)
	go func() { uploaded <- uploadTokenAsync(h, secret, task, "narrowed.pdf", gate) }()
	awaitSignal(t, gate.started, "upload never read the body")

	tokens.mu.Lock()
	for i := range tokens.list {
		if tokens.list[i].ID == "narrowed" {
			tokens.list[i].Scope = tokenRead
		}
	}
	tokens.mu.Unlock()
	close(gate.release)

	late := awaitReply(t, uploaded, "upload did not finish after the token was narrowed")
	if late.Code != http.StatusForbidden {
		t.Fatalf("upload after token was narrowed: HTTP %d %s, want 403", late.Code, late.Body.String())
	}
	if !strings.Contains(late.Body.String(), "this token may only read") {
		t.Fatalf("upload after token was narrowed: body %q, want the read-only scope denial", late.Body.String())
	}
	if files := blobFiles(t, dir); len(files) != 0 {
		t.Fatalf("a rejected upload left blobs: %v", files)
	}
	if rows := attachmentRows(t, t.Context(), db, task); rows != 0 {
		t.Fatalf("rejected upload committed %d attachment rows", rows)
	}
}
