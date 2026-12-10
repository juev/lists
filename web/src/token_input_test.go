package main

import (
	"bytes"
	"errors"
	"net/http"
	"strings"
	"testing"
)

// paddedTokenBody builds a valid JSON object exactly size bytes long, with the
// given prefix and suffix around a run of filler.
func paddedTokenBody(prefix, suffix string, size int) []byte {
	pad := size - len(prefix) - len(suffix)
	if pad < 0 {
		panic("token body prefix and suffix exceed the requested size")
	}
	return []byte(prefix + strings.Repeat("a", pad) + suffix)
}

// The token body limit is exact at both management operations, whether the
// length is declared or arrives with the body (unknown length): one byte over
// is 413, and a body exactly at tokenMaxBody is still read and parsed.
func TestTokenBodyLimitAtBothOperations(t *testing.T) {
	operations := []struct {
		name, path string
		prefix     string
	}{
		{"create", "/api/tokens", `{"name":"max","scope":"read","pad":"`},
		{"revoke", "/api/tokens/revoke", `{"id":"missing","pad":"`},
	}
	for _, op := range operations {
		t.Run(op.name, func(t *testing.T) {
			dir := t.TempDir()
			h := webRoutes("test", nil, dir, "fixture-only", false, fixtureLimits())
			cookie := tokenLogin(t, h)

			exact := paddedTokenBody(op.prefix, `"}`, tokenMaxBody)
			if len(exact) != tokenMaxBody {
				t.Fatalf("exact body is %d bytes, want %d", len(exact), tokenMaxBody)
			}
			if w := tokenAdminBody(h, cookie, op.path, bytes.NewReader(exact), int64(len(exact))); w.Code != http.StatusOK {
				t.Fatalf("%s at the limit: HTTP %d %s, want 200", op.name, w.Code, w.Body.String())
			}

			over := append(append([]byte(nil), exact...), ' ')
			if len(over) != tokenMaxBody+1 {
				t.Fatalf("over body is %d bytes, want %d", len(over), tokenMaxBody+1)
			}
			if w := tokenAdminBody(h, cookie, op.path, bytes.NewReader(over), int64(len(over))); w.Code != http.StatusRequestEntityTooLarge {
				t.Fatalf("%s with a declared over-limit body: HTTP %d %s, want 413", op.name, w.Code, w.Body.String())
			}
			if w := tokenAdminBody(h, cookie, op.path, bytes.NewReader(over), -1); w.Code != http.StatusRequestEntityTooLarge {
				t.Fatalf("%s with an unknown-length over-limit body: HTTP %d %s, want 413", op.name, w.Code, w.Body.String())
			}
		})
	}
}

// A token body that is not valid UTF-8 is refused instead of being parsed with
// the invalid bytes replaced by U+FFFD. Both management operations apply the
// same contract, and a refused create writes nothing.
func TestTokenArgsRejectsInvalidUTF8(t *testing.T) {
	dir := t.TempDir()
	h := webRoutes("test", nil, dir, "fixture-only", false, fixtureLimits())
	cookie := tokenLogin(t, h)

	body := []byte("{\"name\":\"bad\xff\xfe\",\"scope\":\"read\",\"id\":\"x\"}")
	for _, path := range []string{"/api/tokens", "/api/tokens/revoke"} {
		w := tokenAdminBody(h, cookie, path, bytes.NewReader(body), -1)
		if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "invalid JSON") {
			t.Fatalf("%s with invalid UTF-8: HTTP %d %s, want 400 invalid JSON", path, w.Code, w.Body.String())
		}
	}
	tokens, err := openAPITokens(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(tokens.list) != 0 {
		t.Fatalf("an invalid UTF-8 create left %d tokens", len(tokens.list))
	}
}

// failingReadBody fails on the first read, standing in for a body that breaks
// while it is being read. The request is a 400, not a panic or a 500.
type failingReadBody struct{}

func (failingReadBody) Read([]byte) (int, error) { return 0, errors.New("synthetic read failure") }

func TestTokenBodyReadErrorIsRefused(t *testing.T) {
	dir := t.TempDir()
	h := webRoutes("test", nil, dir, "fixture-only", false, fixtureLimits())
	cookie := tokenLogin(t, h)

	for _, path := range []string{"/api/tokens", "/api/tokens/revoke"} {
		w := tokenAdminBody(h, cookie, path, failingReadBody{}, -1)
		if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "unreadable body") {
			t.Fatalf("%s with a failing body: HTTP %d %s, want 400 unreadable body", path, w.Code, w.Body.String())
		}
	}
}
