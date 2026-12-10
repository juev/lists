package main

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// tokenCallBody is a /api/call with a token and no cookie or X-Lists header,
// the way a script sends it. The body may be held still by a gateReader.
func tokenCallBody(h http.Handler, secret string, body io.Reader) *httptest.ResponseRecorder {
	r := httptest.NewRequest("POST", "/api/call", body)
	r.Header.Set("Authorization", "Bearer "+secret)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

// tokenAdminBody is a browser token-admin request whose body is a stream, so a
// test can hold it in flight while the session changes.
func tokenAdminBody(h http.Handler, cookie *http.Cookie, path string, body io.Reader, length int64) *httptest.ResponseRecorder {
	r := httptest.NewRequest("POST", path, body)
	r.ContentLength = length
	r.AddCookie(cookie)
	r.Header.Set("X-Lists", "1")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

func inboxTitles(t *testing.T, h http.Handler, cookie *http.Cookie) []string {
	t.Helper()
	w := tokenAdmin(t, h, cookie, "GET", "/api/tasks?scope=inbox", "")
	if w.Code != 200 {
		t.Fatalf("inbox: HTTP %d %s", w.Code, w.Body.String())
	}
	var rows []struct{ Title string }
	if err := json.Unmarshal(w.Body.Bytes(), &rows); err != nil {
		t.Fatal(err)
	}
	titles := make([]string, 0, len(rows))
	for _, row := range rows {
		titles = append(titles, row.Title)
	}
	return titles
}

// R150/R151: a token revoked while its /api/call body is still arriving must
// not commit the operation. The final check reads the live token under the
// same lock as the write, so revocation cannot land between them.
func TestCallTokenRevokedMidBodyWritesNothing(t *testing.T) {
	db, _, dir, _ := taskStore(t)
	secret := "lists_" + strings.Repeat("v", 64)
	writeTokenFixtureFile(t, dir, tokenFixture{id: "revoked-mid-body", name: "short-lived", scope: "write", secret: secret, created: "2026-12-10T00:00"})
	tokens, err := openAPITokens(dir)
	if err != nil {
		t.Fatal(err)
	}
	h := webRoutesWithTokens("test", db, dir, webAuthConfig{password: "fixture-only"}, fixtureLimits(), tokens, nil, nil, nil)
	cookie := tokenLogin(t, h)
	before := inboxTitles(t, h, cookie)

	const title = "revoked mid body"
	payload := []byte(`{"op":"quickAdd","text":"` + title + `","scope":"inbox"}`)
	gate := &gateReader{data: payload, started: make(chan struct{}), release: make(chan struct{})}
	called := make(chan *httptest.ResponseRecorder, 1)
	go func() { called <- tokenCallBody(h, secret, gate) }()
	awaitSignal(t, gate.started, "/api/call never read the body")

	w := tokenAdmin(t, h, cookie, "POST", "/api/tokens/revoke", `{"id":"revoked-mid-body"}`)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"known":true`) {
		t.Fatalf("revoke while the call was in flight: HTTP %d %s", w.Code, w.Body.String())
	}
	close(gate.release)

	late := awaitReply(t, called, "/api/call did not finish after the revocation")
	if late.Code != http.StatusUnauthorized || !strings.Contains(late.Body.String(), "unknown or revoked token") {
		t.Fatalf("call after revocation: HTTP %d %s, want 401 unknown or revoked token", late.Code, late.Body.String())
	}
	after := inboxTitles(t, h, cookie)
	if len(after) != len(before) || slices.Contains(after, title) {
		t.Fatalf("inbox after the refused call: %#v, want the earlier %d tasks", after, len(before))
	}
}

// A session that expires while an /api/call body is arriving must not commit
// either. The refusal is the same 401 a live check gives, and the state is the
// state before the request.
func TestCallSessionExpiredMidBodyWritesNothing(t *testing.T) {
	previous := sessionTTL
	sessionTTL = 300 * time.Millisecond
	t.Cleanup(func() { sessionTTL = previous })

	db, _, dir, _ := taskStore(t)
	h := webRoutes("test", db, dir, "fixture-only", false, fixtureLimits())
	cookie := tokenLogin(t, h)
	before := inboxTitles(t, h, cookie)

	const title = "expired mid body"
	payload := []byte(`{"op":"quickAdd","text":"` + title + `","scope":"inbox"}`)
	gate := &gateReader{data: payload, started: make(chan struct{}), release: make(chan struct{})}
	called := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		r := httptest.NewRequest("POST", "/api/call", gate)
		r.AddCookie(cookie)
		r.Header.Set("X-Lists", "1")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		called <- w
	}()
	awaitSignal(t, gate.started, "/api/call never read the body")
	<-time.After(sessionTTL + 100*time.Millisecond)
	close(gate.release)

	late := awaitReply(t, called, "/api/call did not finish after the expiry")
	if late.Code != http.StatusUnauthorized || !strings.Contains(late.Body.String(), "login required") {
		t.Fatalf("call after expiry: HTTP %d %s, want 401 login required", late.Code, late.Body.String())
	}
	fresh := tokenLogin(t, h)
	after := inboxTitles(t, h, fresh)
	if len(after) != len(before) || slices.Contains(after, title) {
		t.Fatalf("inbox after the expired call: %#v, want the earlier %d tasks", after, len(before))
	}
}

// R150: revoking a token releases its undo history under the lock that owns
// the history map. The test reuses the id with a fresh secret; without the
// release the new token could undo the revoked token's action.
func TestRevokedTokenUndoHistoryIsReleased(t *testing.T) {
	db, _, dir, _ := taskStore(t)
	first := "lists_" + strings.Repeat("w", 64)
	writeTokenFixtureFile(t, dir, tokenFixture{id: "reused", name: "first", scope: "write", secret: first, created: "2026-12-10T00:00"})
	tokens, err := openAPITokens(dir)
	if err != nil {
		t.Fatal(err)
	}
	h := webRoutesWithTokens("test", db, dir, webAuthConfig{password: "fixture-only"}, fixtureLimits(), tokens, nil, nil, nil)
	cookie := tokenLogin(t, h)

	const title = "history must not survive"
	if w := tokenCall(t, h, nil, first, `{"op":"quickAdd","text":"`+title+`","scope":"inbox"}`); w.Code != 200 {
		t.Fatalf("token quickAdd: HTTP %d %s", w.Code, w.Body.String())
	}
	w := tokenAdmin(t, h, cookie, "POST", "/api/tokens/revoke", `{"id":"reused"}`)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"known":true`) {
		t.Fatalf("revoke: HTTP %d %s", w.Code, w.Body.String())
	}

	// A new token cannot get this id from the interface, but reusing it makes
	// the difference between a released and a retained history observable.
	second := "lists_" + strings.Repeat("x", 64)
	tokens.mu.Lock()
	tokens.list = append(tokens.list, apiToken{
		ID: "reused", Name: "second", Scope: tokenWrite,
		Hash: digestSecret(second), Created: minuteNow(),
	})
	tokens.mu.Unlock()

	w = tokenCall(t, h, nil, second, `{"op":"undo"}`)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"changed":0`) {
		t.Fatalf("undo with the replacement token: HTTP %d %s, want changed 0", w.Code, w.Body.String())
	}
	if titles := inboxTitles(t, h, cookie); !slices.Contains(titles, title) {
		t.Fatalf("the revoked token's history removed %q: %#v", title, titles)
	}
}

// A request to issue or revoke a token reads its body before the write. A
// session that ends during that read must be caught at the final boundary:
// no token is issued, and a revocation does not happen.
func TestTokenAdminRevalidatesSessionAfterBody(t *testing.T) {
	previous := sessionTTL
	sessionTTL = 300 * time.Millisecond
	t.Cleanup(func() { sessionTTL = previous })

	t.Run("issue", func(t *testing.T) {
		dir := t.TempDir()
		h := webRoutes("test", nil, dir, "fixture-only", false, fixtureLimits())
		cookie := tokenLogin(t, h)

		payload := []byte(`{"name":"late","scope":"read"}`)
		gate := &gateReader{data: payload, started: make(chan struct{}), release: make(chan struct{})}
		created := make(chan *httptest.ResponseRecorder, 1)
		go func() { created <- tokenAdminBody(h, cookie, "/api/tokens", gate, int64(len(payload))) }()
		awaitSignal(t, gate.started, "token create never read the body")
		<-time.After(sessionTTL + 100*time.Millisecond)
		close(gate.release)

		late := awaitReply(t, created, "token create did not finish after the expiry")
		if late.Code != http.StatusUnauthorized || !strings.Contains(late.Body.String(), "login required") {
			t.Fatalf("token create after expiry: HTTP %d %s, want 401 login required", late.Code, late.Body.String())
		}
		tokens, err := openAPITokens(dir)
		if err != nil {
			t.Fatal(err)
		}
		if len(tokens.list) != 0 {
			t.Fatalf("an expired session issued %d tokens", len(tokens.list))
		}
		if _, err := os.Stat(filepath.Join(dir, apiTokenFile)); !os.IsNotExist(err) {
			t.Fatalf("an expired session wrote api-tokens.json: %v", err)
		}
	})

	t.Run("revoke", func(t *testing.T) {
		dir := t.TempDir()
		secret := "lists_" + strings.Repeat("y", 64)
		writeTokenFixtureFile(t, dir, tokenFixture{id: "keep", name: "keep", scope: "read", secret: secret, created: "2026-12-10T00:00"})
		h := webRoutes("test", nil, dir, "fixture-only", false, fixtureLimits())
		cookie := tokenLogin(t, h)

		payload := []byte(`{"id":"keep"}`)
		gate := &gateReader{data: payload, started: make(chan struct{}), release: make(chan struct{})}
		revoked := make(chan *httptest.ResponseRecorder, 1)
		go func() { revoked <- tokenAdminBody(h, cookie, "/api/tokens/revoke", gate, int64(len(payload))) }()
		awaitSignal(t, gate.started, "token revoke never read the body")
		<-time.After(sessionTTL + 100*time.Millisecond)
		close(gate.release)

		late := awaitReply(t, revoked, "token revoke did not finish after the expiry")
		if late.Code != http.StatusUnauthorized || !strings.Contains(late.Body.String(), "login required") {
			t.Fatalf("token revoke after expiry: HTTP %d %s, want 401 login required", late.Code, late.Body.String())
		}
		if w := tokenRequest(t, h, "GET", "/api/overview", secret, "192.0.2.60:6000"); w.Code != 503 {
			t.Fatalf("token after the refused revoke: HTTP %d, want 503 (still authorised)", w.Code)
		}
	})
}

// R152: a token is 256 random bits. The old two-UUID construction fixed bits
// at the UUID version and variant positions; this checks that those positions
// now vary, and that each secret is unique.
func TestTokenSecretCarries256RandomBits(t *testing.T) {
	const samples = 64
	positions := []int{12, 16, 44, 48}
	seen := make(map[string]bool, samples)
	values := make([]map[byte]bool, len(positions))
	for i := range values {
		values[i] = make(map[byte]bool)
	}
	for i := 0; i < samples; i++ {
		secret, err := newTokenSecret()
		if err != nil {
			t.Fatal(err)
		}
		if !strings.HasPrefix(secret, apiTokenPrefix) || len(secret) != len(apiTokenPrefix)+64 {
			t.Fatalf("secret %q is not %s followed by 64 hex digits", secret, apiTokenPrefix)
		}
		tail := strings.TrimPrefix(secret, apiTokenPrefix)
		if _, err := hex.DecodeString(tail); err != nil {
			t.Fatalf("secret %q is not hex: %v", secret, err)
		}
		if seen[secret] {
			t.Fatalf("newTokenSecret repeated %q", secret)
		}
		seen[secret] = true
		for j, at := range positions {
			values[j][tail[at]] = true
		}
	}
	for j, at := range positions {
		if len(values[j]) < 2 {
			t.Fatalf("hex position %d is fixed at %v across %d secrets; the bytes are not 256 random bits", at, values[j], samples)
		}
	}
}

// A failed registry write is a 500 with a public message that names neither
// the data path nor a credential. The operator detail stays in the log.
func TestTokenPersistenceErrorIsPubliclyGeneric(t *testing.T) {
	dir := t.TempDir()
	secret := "lists_" + strings.Repeat("z", 64)
	writeTokenFixtureFile(t, dir, tokenFixture{id: "keep", name: "keep", scope: "read", secret: secret, created: "2026-12-10T00:00"})
	h := webRoutes("test", nil, dir, "fixture-only", false, fixtureLimits())
	cookie := tokenLogin(t, h)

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

	for _, request := range []struct{ path, body string }{
		{"/api/tokens", `{"name":"new","scope":"read"}`},
		{"/api/tokens/revoke", `{"id":"keep"}`},
	} {
		w := tokenAdmin(t, h, cookie, "POST", request.path, request.body)
		if w.Code != http.StatusInternalServerError {
			t.Fatalf("%s: HTTP %d %s, want 500", request.path, w.Code, w.Body.String())
		}
		if got := strings.TrimSpace(w.Body.String()); got != `{"error":"cannot save API tokens"}` {
			t.Fatalf("%s: body %q, want the generic persistence error", request.path, got)
		}
		if strings.Contains(w.Body.String(), dir) || strings.Contains(w.Body.String(), apiTokenFile) {
			t.Fatalf("%s: the error names a path: %q", request.path, w.Body.String())
		}
		if strings.Contains(w.Body.String(), strings.TrimPrefix(secret, apiTokenPrefix)) || strings.Contains(w.Body.String(), digestSecret(secret)) {
			t.Fatalf("%s: the error contains a credential: %q", request.path, w.Body.String())
		}
	}
	if !strings.Contains(logged.String(), apiTokenFile) {
		t.Fatalf("the operator log has no write detail: %q", logged.String())
	}
	if strings.Contains(logged.String(), strings.TrimPrefix(secret, apiTokenPrefix)) || strings.Contains(logged.String(), digestSecret(secret)) {
		t.Fatalf("the log contains a credential: %q", logged.String())
	}
	// A failed revoke leaves the token working.
	if w := tokenRequest(t, h, "GET", "/api/overview", secret, "192.0.2.61:6000"); w.Code != 503 {
		t.Fatalf("token after the refused revoke: HTTP %d, want 503 (still authorised)", w.Code)
	}
}
