package caldav

import (
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestDeleteObjectRejectsMissingVersionAndDirectory(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Errorf("unsafe DELETE reached the server: %s", r.URL.Path)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer server.Close()
	for _, fixture := range []struct{ href, etag string }{
		{"/tasks/item.ics", ""}, {"/tasks/item.ics", "*"}, {"/tasks/item.ics", `W/"old"`}, {"/tasks/", `"collection"`},
	} {
		if removed, err := DeleteObject(t.Context(), server.URL, "", "", fixture.href, fixture.etag); err == nil || removed {
			t.Fatalf("unsafe deletion accepted: %+v (%v)", fixture, err)
		}
	}
}

func TestPutObjectRequiresVersionPrecondition(t *testing.T) {
	const body = "BEGIN:VCALENDAR\r\nBEGIN:VTODO\r\nUID:one\r\nEND:VTODO\r\nEND:VCALENDAR\r\n"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sent, err := io.ReadAll(r.Body)
		user, pass, auth := r.BasicAuth()
		if r.Method != http.MethodPut || r.URL.Path != "/inbox/task.ics" || err != nil || string(sent) != body ||
			!auth || user != "fixture" || pass != "private fixture" || r.Header.Get("Content-Type") != "text/calendar; charset=utf-8" {
			t.Error("PUT did not preserve the path, authentication, media type or body")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		switch {
		case r.Header.Get("If-None-Match") == "*" && r.Header.Get("If-Match") == "":
			w.Header().Set("ETag", `"first"`)
			w.WriteHeader(http.StatusCreated)
		case r.Header.Get("If-Match") == `"first"` && r.Header.Get("If-None-Match") == "":
			w.Header().Set("ETag", `"second"`)
			w.WriteHeader(http.StatusNoContent)
		case r.Header.Get("If-Match") == `"stale"` && r.Header.Get("If-None-Match") == "":
			w.WriteHeader(http.StatusPreconditionFailed)
		default:
			t.Error("PUT reached the server without an exact object precondition")
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	defer server.Close()
	put := func(etag string) (string, error) {
		return PutObject(t.Context(), server.URL, "fixture", "private fixture", "/inbox/task.ics", etag, body)
	}
	if etag, err := put(""); err != nil || etag != `"first"` {
		t.Fatalf("create object: %q (%v)", etag, err)
	}
	if etag, err := put(`"first"`); err != nil || etag != `"second"` {
		t.Fatalf("update object: %q (%v)", etag, err)
	}
	if _, err := put(`"stale"`); !errors.Is(err, ErrConflict) {
		t.Fatalf("stale ETag did not return a conflict: %v", err)
	}
	for _, invalid := range []string{"*", `W/"first"`, `"first", "second"`} {
		if _, err := put(invalid); err == nil || errors.Is(err, ErrConflict) {
			t.Fatalf("invalid update ETag %q was not rejected: %v", invalid, err)
		}
	}
}
