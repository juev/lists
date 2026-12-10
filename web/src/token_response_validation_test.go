package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// An Authorization value is parsed as HTTP defines it: an ASCII auth-scheme,
// then only SP or HTAB, then a visible-ASCII credential. Unicode whitespace,
// non-ASCII bytes and control bytes are refused, not treated as separators or
// folded into the scheme; a well-formed non-Bearer value keeps the cookie path.
func TestBearerSecretUsesHTTPBytes(t *testing.T) {
	cases := []struct {
		name    string
		value   string
		secret  string
		ok      bool
		refused bool
	}{
		{"single bearer", "Bearer lists_abc", "lists_abc", true, false},
		{"tab separator", "Bearer\tlists_abc", "lists_abc", true, false},
		{"several spaces", "Bearer   lists_abc", "lists_abc", true, false},
		{"bare bearer", "Bearer", "", true, false},
		{"bearer and trailing space", "Bearer ", "", true, false},
		{"other scheme", "Basic abc", "", false, false},
		{"other bare scheme", "Basic", "", false, false},
		{"other scheme with parameter", "Basic realm=lists", "", false, false},
		{"scheme without separator", "Basic:realm=lists", "", false, true},
		{"bearer without separator", "Bearer:lists_abc", "", false, true},
		{"scheme then slash credential", "Digest/abc", "", false, true},
		{"empty header", "", "", false, false},
		{"no-break space separator", "Bearer\u00a0lists_abc", "", false, true},
		{"em space separator", "Bearer\u2003lists_abc", "", false, true},
		{"vertical tab separator", "Bearer\vlisted", "", false, true},
		{"non-ASCII scheme", "Bear\u00e9r lists_abc", "", false, true},
		{"non-ASCII credential", "Bearer lists_\u00e9", "", false, true},
		{"control byte in credential", "Bearer lists_\x7f", "", false, true},
		{"leading Unicode space", "\u00a0Bearer lists_abc", "", false, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodGet, "/api/overview", nil)
			r.Header.Set("Authorization", tc.value)
			secret, ok, refused := bearerSecret(r)
			if secret != tc.secret || ok != tc.ok || refused != tc.refused {
				t.Fatalf("bearerSecret(%q) = %q, %v, %v; want %q, %v, %v",
					tc.value, secret, ok, refused, tc.secret, tc.ok, tc.refused)
			}
		})
	}
}

// A malformed Authorization value is a 400, even when a live session cookie
// could have answered; it never silently falls back to that session. A
// well-formed non-Bearer value still follows the documented cookie path.
func TestMalformedAuthorizationNeverFallsBackToCookie(t *testing.T) {
	dir := t.TempDir()
	h := webRoutes("test", nil, dir, "fixture-only", false, fixtureLimits())
	cookie := tokenLogin(t, h)

	for _, value := range []string{"Bearer\u00a0lists_abc", "Bearer lists_\u00e9", "Bear\u00e9r lists_abc",
		"Basic:realm=lists", "Digest/abc", "Bearer:lists_abc"} {
		r := httptest.NewRequest(http.MethodGet, "/api/overview", nil)
		r.AddCookie(cookie)
		r.Header.Set("Authorization", value)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != http.StatusBadRequest {
			t.Fatalf("malformed Authorization %q with a session: HTTP %d, want 400", value, w.Code)
		}
	}

	for _, value := range []string{"Basic realm=lists", "Basic"} {
		r := httptest.NewRequest(http.MethodGet, "/api/overview", nil)
		r.AddCookie(cookie)
		r.Header.Set("Authorization", value)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != http.StatusServiceUnavailable {
			t.Fatalf("valid non-Bearer %q with a session: HTTP %d, want 503 (cookie path, no store)", value, w.Code)
		}
	}
}

// tokenCreateName creates a token with a raw JSON body and returns the stored
// name, or the status when the request was refused.
func tokenCreateName(t *testing.T, h http.Handler, cookie *http.Cookie, body string) (int, string) {
	t.Helper()
	w := tokenAdmin(t, h, cookie, http.MethodPost, "/api/tokens", body)
	if w.Code != http.StatusOK {
		return w.Code, ""
	}
	var made struct{ Name string }
	if err := json.Unmarshal(w.Body.Bytes(), &made); err != nil {
		t.Fatalf("create reply: %v: %s", err, w.Body.String())
	}
	return w.Code, made.Name
}

// Token management JSON refuses an unpaired surrogate escape instead of letting
// encoding/json turn it into U+FFFD, on both create and revoke. A valid
// surrogate pair and a literal U+FFFD stay exactly as sent.
func TestTokenJSONSurrogates(t *testing.T) {
	dir := t.TempDir()
	h := webRoutes("test", nil, dir, "fixture-only", false, fixtureLimits())
	cookie := tokenLogin(t, h)

	refused := []struct{ path, body string }{
		{"/api/tokens", `{"name":"\uD800","scope":"read"}`},
		{"/api/tokens", `{"name":"\uDC00","scope":"read"}`},
		{"/api/tokens", `{"name":"\uD800\u0041","scope":"read"}`},
		{"/api/tokens", `{"name":"\uDC00\uD800","scope":"read"}`},
		{"/api/tokens/revoke", `{"id":"\uD800"}`},
	}
	for _, tc := range refused {
		w := tokenAdmin(t, h, cookie, http.MethodPost, tc.path, tc.body)
		if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "invalid JSON") {
			t.Fatalf("%s %s: HTTP %d %s, want 400 invalid JSON", tc.path, tc.body, w.Code, w.Body.String())
		}
	}

	if code, name := tokenCreateName(t, h, cookie, `{"name":"\uD83D\uDE00","scope":"read"}`); code != http.StatusOK || name != "\U0001F600" {
		t.Fatalf("valid surrogate pair: HTTP %d name %q, want 200 %q", code, name, "\U0001F600")
	}
	if code, name := tokenCreateName(t, h, cookie, `{"name":"\uFFFD","scope":"read"}`); code != http.StatusOK || name != "\uFFFD" {
		t.Fatalf("escaped replacement character: HTTP %d name %q, want 200 %q", code, name, "\uFFFD")
	}
	literal := "{\"name\":\"\uFFFD\",\"scope\":\"read\"}"
	if code, name := tokenCreateName(t, h, cookie, literal); code != http.StatusOK || name != "\uFFFD" {
		t.Fatalf("literal replacement character: HTTP %d name %q, want 200 %q", code, name, "\uFFFD")
	}
}

// The token registry read from disk is untrusted input. encoding/json would
// replace invalid UTF-8 and unpaired surrogate escapes with U+FFFD and accept
// the document; that would both import a corrupted token and write the
// corruption back. Such a file is refused before it becomes the live registry,
// while valid imported tokens, a valid surrogate pair and a literal U+FFFD are
// kept exactly as they are.
func TestAPITokenRegistryRejectsMalformedUnicode(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, apiTokenFile)
	hash := strings.Repeat("a", 64)
	entry := func(nameJSON string) []byte {
		return []byte(`{"tokens":[{"id":"id-1","name":` + nameJSON + `,"scope":"read","hash":"` + hash + `","created":"2026-12-10T00:00"}]}`)
	}

	refused := []struct {
		label string
		data  []byte
	}{
		{"invalid UTF-8", entry("\"bad\xff\"")},
		{"unpaired high surrogate", entry(`"\uD800"`)},
		{"unpaired low surrogate", entry(`"\uDC00"`)},
		{"high surrogate then non-low", entry(`"\uD800\u0041"`)},
	}
	for _, tc := range refused {
		t.Run(tc.label, func(t *testing.T) {
			if err := os.WriteFile(path, tc.data, 0o600); err != nil {
				t.Fatal(err)
			}
			if _, err := openAPITokens(dir); err == nil {
				t.Fatalf("%s registry was accepted", tc.label)
			}
			after, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(tc.data, after) {
				t.Fatalf("%s registry was rewritten after refusal", tc.label)
			}
		})
	}

	valid := []struct {
		label    string
		nameJSON string
		want     string
	}{
		{"literal replacement character", "\"\uFFFD\"", "\uFFFD"},
		{"escaped replacement character", `"\uFFFD"`, "\uFFFD"},
		{"valid surrogate pair", `"\uD83D\uDE00"`, "\U0001F600"},
	}
	for _, tc := range valid {
		t.Run(tc.label, func(t *testing.T) {
			if err := os.WriteFile(path, entry(tc.nameJSON), 0o600); err != nil {
				t.Fatal(err)
			}
			store, err := openAPITokens(dir)
			if err != nil {
				t.Fatalf("%s registry was refused: %v", tc.label, err)
			}
			if len(store.list) != 1 || store.list[0].Name != tc.want || store.list[0].Hash != hash {
				t.Fatalf("%s imported %+v, want one token name %q with its hash", tc.label, store.list, tc.want)
			}
			if err := store.saveLocked(store.list); err != nil {
				t.Fatalf("%s registry could not be persisted: %v", tc.label, err)
			}
			again, err := openAPITokens(dir)
			if err != nil {
				t.Fatalf("%s registry did not reopen: %v", tc.label, err)
			}
			if len(again.list) != 1 || again.list[0].Name != tc.want {
				t.Fatalf("%s registry after a write is %+v, want name %q", tc.label, again.list, tc.want)
			}
		})
	}
}
