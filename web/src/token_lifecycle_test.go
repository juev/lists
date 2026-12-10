package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// tokenAdmin sends a request as the browser session, with the CSRF header the
// interface sends for every POST.
func tokenAdmin(t *testing.T, h http.Handler, cookie *http.Cookie, method, path, body string) *httptest.ResponseRecorder {
	t.Helper()
	var reader io.Reader
	if body != "" {
		reader = strings.NewReader(body)
	}
	r := httptest.NewRequest(method, path, reader)
	r.AddCookie(cookie)
	if method == http.MethodPost {
		r.Header.Set("X-Lists", "1")
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

func rawTokenArgs(name, scope string) map[string]json.RawMessage {
	fields := make(map[string]json.RawMessage)
	if name != "" {
		fields["name"], _ = json.Marshal(name)
	}
	if scope != "" {
		fields["scope"], _ = json.Marshal(scope)
	}
	return fields
}

// R150 over HTTP: the browser lists, creates and revokes; the secret is shown
// once; only its hash reaches the owner-only file; the token survives a
// restart and stops working as soon as it is revoked.
func TestR150TokenLifecycleOverHTTP(t *testing.T) {
	dir := t.TempDir()
	h := webRoutes("test", nil, dir, "fixture-only", false, fixtureLimits())
	cookie := tokenLogin(t, h)

	if w := tokenAdmin(t, h, cookie, "GET", "/api/tokens", ""); w.Code != 200 || strings.TrimSpace(w.Body.String()) != "[]" {
		t.Fatalf("empty list: HTTP %d %s", w.Code, w.Body.String())
	}

	w := tokenAdmin(t, h, cookie, "POST", "/api/tokens", `{"name":" скрипт ","scope":"read"}`)
	if w.Code != 200 {
		t.Fatalf("create: HTTP %d %s", w.Code, w.Body.String())
	}
	var made struct {
		ID      string  `json:"id"`
		Name    string  `json:"name"`
		Scope   string  `json:"scope"`
		Created string  `json:"created"`
		Used    *string `json:"used"`
		Token   string  `json:"token"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &made); err != nil {
		t.Fatal(err)
	}
	if made.ID == "" || made.Name != "скрипт" || made.Scope != "read" || made.Created == "" || made.Used != nil {
		t.Fatalf("created token: %#v", made)
	}
	if !strings.HasPrefix(made.Token, apiTokenPrefix) || len(made.Token) != len(apiTokenPrefix)+64 {
		t.Fatalf("secret %q is not %s followed by 64 hex digits", made.Token, apiTokenPrefix)
	}
	if _, err := hex.DecodeString(strings.TrimPrefix(made.Token, apiTokenPrefix)); err != nil {
		t.Fatalf("secret tail is not hex: %v", err)
	}

	// The list shows metadata only; the secret and its hash are absent.
	w = tokenAdmin(t, h, cookie, "GET", "/api/tokens", "")
	if w.Code != 200 {
		t.Fatalf("list: HTTP %d", w.Code)
	}
	var rows []map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &rows); err != nil {
		t.Fatal(err)
	}
	if len(rows) != 1 || rows[0]["name"] != "скрипт" || rows[0]["scope"] != "read" || rows[0]["used"] != nil {
		t.Fatalf("listed token: %#v", rows)
	}
	if _, ok := rows[0]["hash"]; ok {
		t.Fatal("the list exposes the hash")
	}
	if _, ok := rows[0]["token"]; ok {
		t.Fatal("the list exposes the secret")
	}

	path := filepath.Join(dir, apiTokenFile)
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256([]byte(made.Token))
	if strings.Contains(string(data), strings.TrimPrefix(made.Token, apiTokenPrefix)) {
		t.Fatal("api-tokens.json holds the token itself")
	}
	var document struct {
		Tokens []apiTokenJSON `json:"tokens"`
	}
	if err := json.Unmarshal(data, &document); err != nil {
		t.Fatal(err)
	}
	if len(document.Tokens) != 1 || document.Tokens[0].Hash == nil || *document.Tokens[0].Hash != hex.EncodeToString(sum[:]) {
		t.Fatalf("stored registry: %s", data)
	}
	if info, err := os.Stat(path); err != nil {
		t.Fatal(err)
	} else if mode := info.Mode().Perm(); mode != 0o600 {
		t.Fatalf("api-tokens.json mode %o, want 600", mode)
	}

	// A restart reads the same file: the token still works and the list is
	// the same. Nothing else is needed to keep it alive.
	reopened, err := openAPITokens(dir)
	if err != nil {
		t.Fatal(err)
	}
	if caller := reopened.check(made.Token); caller == nil || caller.Name != "скрипт" || caller.Scope != tokenRead {
		t.Fatalf("token after restart: %#v", caller)
	}

	// Revocation through the interface takes effect for the next request and
	// is persisted, so a restart does not bring the token back.
	w = tokenAdmin(t, h, cookie, "POST", "/api/tokens/revoke", `{"id":"`+made.ID+`"}`)
	if w.Code != 200 || strings.TrimSpace(w.Body.String()) != `{"known":true,"ok":true}` {
		t.Fatalf("revoke: HTTP %d %s", w.Code, w.Body.String())
	}
	if w := tokenRequest(t, h, "GET", "/api/overview", made.Token, "192.0.2.40:4000"); w.Code != 401 {
		t.Fatalf("revoked token: HTTP %d, want 401", w.Code)
	}
	after, err := openAPITokens(dir)
	if err != nil {
		t.Fatal(err)
	}
	if after.check(made.Token) != nil {
		t.Fatal("revoked token came back after a restart")
	}
	w = tokenAdmin(t, h, cookie, "POST", "/api/tokens/revoke", `{"id":"`+made.ID+`"}`)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"known":false`) {
		t.Fatalf("second revoke: HTTP %d %s", w.Code, w.Body.String())
	}
}

// The sequential cutover: a registry written by the Rust server stays valid.
// The Go server opens it, keeps the existing hashes, and its own writes leave
// the old token and the new one in one compatible document.
func TestR150ExistingRustRegistrySurvivesCutover(t *testing.T) {
	dir := t.TempDir()
	old := tokenFixture{id: "rust-id", name: "from rust", scope: "write",
		secret: "lists_" + strings.Repeat("R", 64), created: "2026-12-09T00:00"}
	writeTokenFixtureFile(t, dir, old)
	h := webRoutes("test", nil, dir, "fixture-only", false, fixtureLimits())
	cookie := tokenLogin(t, h)

	w := tokenAdmin(t, h, cookie, "GET", "/api/tokens", "")
	if w.Code != 200 {
		t.Fatalf("list: HTTP %d", w.Code)
	}
	var rows []map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &rows); err != nil {
		t.Fatal(err)
	}
	if len(rows) != 1 || rows[0]["id"] != "rust-id" || rows[0]["name"] != "from rust" || rows[0]["scope"] != "write" {
		t.Fatalf("existing token: %#v", rows)
	}

	w = tokenAdmin(t, h, cookie, "POST", "/api/tokens", `{"name":"new","scope":"read"}`)
	if w.Code != 200 {
		t.Fatalf("create beside an existing token: HTTP %d %s", w.Code, w.Body.String())
	}
	var made struct {
		ID    string `json:"id"`
		Token string `json:"token"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &made); err != nil {
		t.Fatal(err)
	}

	// Both tokens authorise: with no database they reach the route and get
	// 503, which is the authorised-but-unavailable answer.
	if w := tokenRequest(t, h, "GET", "/api/overview", old.secret, "192.0.2.41:4000"); w.Code != 503 {
		t.Fatalf("old Rust token: HTTP %d, want 503", w.Code)
	}
	if w := tokenRequest(t, h, "GET", "/api/overview", made.Token, "192.0.2.42:4000"); w.Code != 503 {
		t.Fatalf("new Go token: HTTP %d, want 503", w.Code)
	}

	reopened, err := openAPITokens(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(reopened.list) != 2 {
		t.Fatalf("registry after the Go write: %d tokens, want 2", len(reopened.list))
	}
	if reopened.check(old.secret) == nil {
		t.Fatal("the Rust token was lost by a Go write")
	}

	// Revoking the old token through the interface leaves the new one alive.
	w = tokenAdmin(t, h, cookie, "POST", "/api/tokens/revoke", `{"id":"rust-id"}`)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"known":true`) {
		t.Fatalf("revoke the Rust token: HTTP %d %s", w.Code, w.Body.String())
	}
	if w := tokenRequest(t, h, "GET", "/api/overview", old.secret, "192.0.2.43:4000"); w.Code != 401 {
		t.Fatalf("revoked Rust token: HTTP %d, want 401", w.Code)
	}
	if w := tokenRequest(t, h, "GET", "/api/overview", made.Token, "192.0.2.44:4000"); w.Code != 503 {
		t.Fatalf("new token after the revoke: HTTP %d, want 503", w.Code)
	}
}

// A name, a scope and the size of the list are checked before anything is
// written, and a bad request leaves the registry as it was.
func TestR150TokenCreateValidation(t *testing.T) {
	dir := t.TempDir()
	h := webRoutes("test", nil, dir, "fixture-only", false, fixtureLimits())
	cookie := tokenLogin(t, h)

	for _, body := range []string{
		`{}`,
		`{"name":"","scope":"read"}`,
		`{"name":"` + strings.Repeat("x", 101) + `","scope":"read"}`,
		"{\"name\":\"a\\nb\",\"scope\":\"read\"}",
		`{"name":"ok","scope":"admin"}`,
		`not json`,
	} {
		if w := tokenAdmin(t, h, cookie, "POST", "/api/tokens", body); w.Code != 400 {
			t.Fatalf("create %q: HTTP %d %s, want 400", body, w.Code, w.Body.String())
		}
	}
	if _, err := os.Stat(filepath.Join(dir, apiTokenFile)); !os.IsNotExist(err) {
		t.Fatalf("a rejected create wrote api-tokens.json: %v", err)
	}

	entries := make([]tokenFixture, 0, maxAPITokens)
	for i := 0; i < maxAPITokens; i++ {
		entries = append(entries, tokenFixture{
			id: fmt.Sprintf("id-%04d", i), name: "full", scope: "read",
			secret: fmt.Sprintf("lists_%064d", i), created: "2026-12-10T00:00",
		})
	}
	writeTokenFixtureFile(t, dir, entries...)
	full, err := openAPITokens(dir)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := full.create(rawTokenArgs("one more", "read")); err == nil {
		t.Fatal("a full registry accepted another token")
	}
	if len(full.list) != maxAPITokens {
		t.Fatalf("full registry changed to %d tokens", len(full.list))
	}
}

// A failed write is an error, is not logged with the secret or its hash, and
// changes neither the file nor the in-memory registry. A revoked token stays
// valid when its removal cannot be persisted.
func TestTokenWriteFailureIsAtomicAndLogsNoCredential(t *testing.T) {
	dir := t.TempDir()
	secret := "lists_" + strings.Repeat("z", 64)
	writeTokenFixtureFile(t, dir, tokenFixture{id: "keep", name: "keep", scope: "read", secret: secret, created: "2026-12-10T00:00"})
	tokens, err := openAPITokens(dir)
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256([]byte(secret))
	hash := hex.EncodeToString(sum[:])

	// Make the temporary path unusable: removing a non-empty directory fails,
	// so OpenFile with O_EXCL cannot create the new document.
	blocker := filepath.Join(dir, apiTokenFile+".tmp")
	if err := os.Mkdir(blocker, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(blocker, "keep"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}

	var logged bytes.Buffer
	previous := log.Writer()
	log.SetOutput(&logged)
	defer log.SetOutput(previous)

	if caller := tokens.check(secret); caller == nil {
		t.Fatal("a read-only check failed before the write was attempted")
	}
	if logged.Len() == 0 {
		t.Fatal("the failed minute-of-use write was not reported")
	}
	if strings.Contains(logged.String(), strings.TrimPrefix(secret, apiTokenPrefix)) || strings.Contains(logged.String(), hash) {
		t.Fatalf("the log contains a credential: %q", logged.String())
	}

	before, err := os.ReadFile(filepath.Join(dir, apiTokenFile))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tokens.create(rawTokenArgs("new", "read")); err == nil {
		t.Fatal("create succeeded although the registry cannot be written")
	} else if strings.Contains(err.Error(), strings.TrimPrefix(secret, apiTokenPrefix)) {
		t.Fatal("the create error contains a credential")
	}
	if len(tokens.list) != 1 || tokens.check(secret) == nil {
		t.Fatal("a failed create changed the in-memory registry")
	}
	if _, err := tokens.revoke("keep"); err == nil {
		t.Fatal("revoke succeeded although the registry cannot be written")
	}
	if tokens.check(secret) == nil {
		t.Fatal("a failed revoke removed the token from memory")
	}
	after, err := os.ReadFile(filepath.Join(dir, apiTokenFile))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(before, after) {
		t.Fatalf("a failed write changed api-tokens.json:\n%s\n%s", before, after)
	}

	// Once the obstacle is gone the same operations succeed and are durable.
	if err := os.RemoveAll(blocker); err != nil {
		t.Fatal(err)
	}
	if _, err := tokens.create(rawTokenArgs("new", "read")); err != nil {
		t.Fatal(err)
	}
	if ok, err := tokens.revoke("keep"); err != nil || !ok {
		t.Fatalf("revoke after the obstacle: known %v, err %v", ok, err)
	}
	reopened, err := openAPITokens(dir)
	if err != nil {
		t.Fatal(err)
	}
	if reopened.check(secret) != nil {
		t.Fatal("the revoked token came back")
	}
	if len(reopened.list) != 1 {
		t.Fatalf("registry after recovery: %d tokens, want 1", len(reopened.list))
	}
}
