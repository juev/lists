package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// A single Authorization value that folds several credentials together is as
// ambiguous as repeated headers. Only a lone Bearer credential is a token; a
// lone non-Bearer credential keeps the documented cookie path.
func TestBearerSecretRefusesCombinedSingleValue(t *testing.T) {
	cases := []struct {
		name      string
		value     string
		secret    string
		ok        bool
		ambiguous bool
	}{
		{"single bearer", "Bearer lists_abc", "lists_abc", true, false},
		{"case-insensitive scheme", "bearer lists_abc", "lists_abc", true, false},
		{"comma-folded bearers", "Bearer lists_abc, Bearer lists_def", "", false, true},
		{"comma-folded schemes", "Basic abc, Bearer lists_abc", "", false, true},
		{"space-folded bearers", "Bearer lists_abc Bearer lists_def", "", false, true},
		{"bearer after another scheme", "Basic abc Bearer lists_abc", "", false, true},
		{"three fields under another scheme", "Basic abc def", "", false, true},
		{"other scheme", "Basic abc", "", false, false},
		{"other scheme with parameter", "Basic realm=lists", "", false, false},
		{"empty header", "", "", false, false},
		{"bare bearer", "Bearer", "", true, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodGet, "/api/overview", nil)
			r.Header.Set("Authorization", tc.value)
			secret, ok, ambiguous := bearerSecret(r)
			if secret != tc.secret || ok != tc.ok || ambiguous != tc.ambiguous {
				t.Fatalf("bearerSecret(%q) = %q, %v, %v; want %q, %v, %v",
					tc.value, secret, ok, ambiguous, tc.secret, tc.ok, tc.ambiguous)
			}
		})
	}

	r := httptest.NewRequest(http.MethodGet, "/api/overview", nil)
	r.Header.Add("Authorization", "Bearer lists_abc")
	r.Header.Add("Authorization", "Bearer lists_def")
	if _, _, ambiguous := bearerSecret(r); !ambiguous {
		t.Fatal("two Authorization values were not ambiguous")
	}
}

// Admission authorises and accounts under one hold of the store lock. A token
// revoked between requests must not leave a recent-use entry behind, and a
// revoked secret must not be admitted again by a later accounting step.
func TestAdmitCountsOnlyLiveToken(t *testing.T) {
	dir := t.TempDir()
	secret := "lists_" + strings.Repeat("q", 64)
	writeTokenFixtureFile(t, dir, tokenFixture{id: "live", name: "live", scope: "read", secret: secret, created: "2026-12-10T00:00"})
	tokens, err := openAPITokens(dir)
	if err != nil {
		t.Fatal(err)
	}

	caller, wait, live := tokens.admit(secret)
	if !live || caller == nil || caller.ID != "live" || wait != 0 {
		t.Fatalf("first admit: caller %#v, wait %v, live %v", caller, wait, live)
	}
	tokens.mu.Lock()
	_, counted := tokens.recent["live"]
	tokens.mu.Unlock()
	if !counted {
		t.Fatal("admitted request was not counted")
	}

	if known, err := tokens.revoke("live"); err != nil || !known {
		t.Fatalf("revoke: known %v, err %v", known, err)
	}
	tokens.mu.Lock()
	_, leftover := tokens.recent["live"]
	tokens.mu.Unlock()
	if leftover {
		t.Fatal("revoke left a recent-use entry")
	}

	caller, _, live = tokens.admit(secret)
	if live || caller != nil {
		t.Fatalf("revoked token admitted: caller %#v, live %v", caller, live)
	}
	tokens.mu.Lock()
	_, recreated := tokens.recent["live"]
	tokens.mu.Unlock()
	if recreated {
		t.Fatal("accounting recreated a recent-use entry after revoke")
	}
}

// The live token is still refused once its window is full, and admission does
// not count that refused request.
func TestAdmitKeepsRateBound(t *testing.T) {
	dir := t.TempDir()
	secret := "lists_" + strings.Repeat("r", 64)
	writeTokenFixtureFile(t, dir, tokenFixture{id: "bound", name: "bound", scope: "read", secret: secret, created: "2026-12-10T00:00"})
	tokens, err := openAPITokens(dir)
	if err != nil {
		t.Fatal(err)
	}

	now := time.Now()
	full := make([]time.Time, apiTokenLimit)
	for i := range full {
		full[i] = now
	}
	tokens.mu.Lock()
	tokens.recent["bound"] = full
	tokens.mu.Unlock()

	caller, wait, live := tokens.admit(secret)
	if !live || caller != nil || wait <= 0 {
		t.Fatalf("full window: caller %#v, wait %v, live %v", caller, wait, live)
	}
	tokens.mu.Lock()
	count := len(tokens.recent["bound"])
	tokens.mu.Unlock()
	if count != apiTokenLimit {
		t.Fatalf("refused request changed the count: %d, want %d", count, apiTokenLimit)
	}
}

// The handler must refuse a credential list folded into one Authorization
// value, even when a live session could otherwise have answered.
func TestCombinedAuthorizationValueIsRefusedOverHTTP(t *testing.T) {
	dir := t.TempDir()
	read := tokenFixture{id: "read-id", name: "reader", scope: "read", secret: "lists_" + strings.Repeat("t", 64), created: "2026-12-10T00:00"}
	writeTokenFixtureFile(t, dir, read)
	h := webRoutes("test", nil, dir, "fixture-only", false, fixtureLimits())
	cookie := tokenLogin(t, h)

	folded := "Bearer " + read.secret + ", Bearer lists_" + strings.Repeat("u", 64)
	r := httptest.NewRequest(http.MethodGet, "/api/overview", nil)
	r.AddCookie(cookie)
	r.Header.Set("Authorization", folded)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("folded Authorization with a session: HTTP %d %s, want 400", w.Code, w.Body.String())
	}
}
