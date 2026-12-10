package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// TestReplyValueDefersEncoding pins the /api/call reply boundary: the handler
// stores a status and a value while the session lock is held, and the value is
// encoded once on the real writer afterwards. No encoded response is kept in
// an intermediate buffer, so a large reply costs one encoding, not two.
func TestReplyValueDefersEncoding(t *testing.T) {
	reply := &replyValue{}
	apiJSON(reply, http.StatusOK, map[string]any{"changed": 1})
	if reply.status != http.StatusOK {
		t.Fatalf("deferred status = %d, want 200", reply.status)
	}
	value, ok := reply.value.(map[string]any)
	if !ok {
		t.Fatalf("deferred value = %#v, want the reply value itself", reply.value)
	}
	if value["changed"] != 1 {
		t.Fatalf("deferred value = %#v, want changed=1", value)
	}

	// Encoding happens on the real writer, with the headers every branch had.
	recorder := httptest.NewRecorder()
	apiJSON(recorder, reply.status, reply.value)
	if recorder.Code != http.StatusOK {
		t.Fatalf("encoded status = %d, want 200", recorder.Code)
	}
	if got := recorder.Header().Get("Content-Type"); got != "application/json; charset=utf-8" {
		t.Fatalf("encoded Content-Type = %q", got)
	}
	if got := recorder.Header().Get("Cache-Control"); got != "no-store" {
		t.Fatalf("encoded Cache-Control = %q", got)
	}
	if body := recorder.Body.String(); !strings.Contains(body, `"changed":1`) {
		t.Fatalf("encoded body = %q", body)
	}
}

// TestReplyValueRefusesDirectWrite keeps the deferred writer from silently
// dropping bytes: the only supported path is a value that is encoded after the
// session lock is released.
func TestReplyValueRefusesDirectWrite(t *testing.T) {
	if _, err := (&replyValue{}).Write([]byte("unexpected")); err == nil {
		t.Fatal("replyValue.Write accepted response bytes")
	}
}
