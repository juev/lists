package webdav

import (
	"bytes"
	"errors"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
)

func TestPutRecoversOnlyWhenCollectionIsMissing(t *testing.T) {
	for _, test := range []struct {
		name         string
		drop, exists bool
	}{
		{name: "explicit conflict"},
		{name: "dropped connection with missing collection", drop: true},
		{name: "dropped connection with existing collection", drop: true, exists: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			var puts, probes, collections, moves atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.Method {
				case http.MethodGet:
					w.WriteHeader(http.StatusNotFound)
				case http.MethodPut:
					if puts.Add(1) > 1 {
						w.WriteHeader(http.StatusCreated)
					} else if !test.drop {
						w.WriteHeader(http.StatusConflict)
					} else {
						conn, _, err := http.NewResponseController(w).Hijack()
						if err != nil {
							t.Errorf("hijack test connection: %v", err)
							return
						}
						_ = conn.Close()
					}
				case "PROPFIND":
					probes.Add(1)
					if r.URL.Path != "/base/lists/log/" || r.Header.Get("Depth") != "0" {
						t.Errorf("unexpected collection probe: %s", r.URL.Path)
					}
					if test.exists {
						w.WriteHeader(http.StatusMultiStatus)
					} else {
						w.WriteHeader(http.StatusNotFound)
					}
				case "MKCOL":
					collections.Add(1)
					w.WriteHeader(http.StatusCreated)
				case "MOVE":
					moves.Add(1)
					w.WriteHeader(http.StatusCreated)
				case http.MethodDelete:
					w.WriteHeader(http.StatusNoContent)
				default:
					t.Errorf("unexpected WebDAV method %s", r.Method)
					w.WriteHeader(http.StatusInternalServerError)
				}
			}))
			defer server.Close()
			remote, err := Open(t.Context(), server.URL+"/base", "user", "secret")
			if err != nil {
				t.Fatal(err)
			}
			err = remote.Put("lists/log/new.jsonl", bytes.Repeat([]byte("x"), 300<<10), false, func() error { return nil })
			if test.exists {
				if err == nil || puts.Load() != 1 || collections.Load() != 0 || moves.Load() != 0 {
					t.Fatalf("retried a transport error for an existing collection: puts=%d, mkdirs=%d, moves=%d, error=%v",
						puts.Load(), collections.Load(), moves.Load(), err)
				}
			} else if err != nil || puts.Load() != 2 || collections.Load() != 3 || moves.Load() != 1 {
				t.Fatalf("did not create the missing collections and retry: puts=%d, mkdirs=%d, moves=%d, error=%v",
					puts.Load(), collections.Load(), moves.Load(), err)
			}
			if (probes.Load() == 1) != test.drop {
				t.Fatalf("unexpected number of collection probes: %d", probes.Load())
			}
		})
	}
}

func TestPutWithoutMoveUsesConditionalRequest(t *testing.T) {
	const target = "/lists/log/file.jsonl"
	var finalPuts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodGet:
			if finalPuts.Load() == 0 {
				w.WriteHeader(http.StatusNotFound)
			} else {
				_, _ = w.Write([]byte("other"))
			}
		case http.MethodPut:
			if r.URL.Path != target {
				w.WriteHeader(http.StatusCreated)
			} else {
				finalPuts.Add(1)
				if got := r.Header.Get("If-None-Match"); got != "*" {
					t.Errorf("final PUT did not guard against replacement: %q", got)
				}
				w.WriteHeader(http.StatusPreconditionFailed)
			}
		case "MOVE":
			w.WriteHeader(http.StatusMethodNotAllowed)
		case http.MethodDelete:
			w.WriteHeader(http.StatusNoContent)
		default:
			t.Errorf("unexpected WebDAV method %s", r.Method)
		}
	}))
	defer server.Close()
	remote, err := Open(t.Context(), server.URL, "user", "secret")
	if err != nil {
		t.Fatal(err)
	}
	if err := remote.Put(target[1:], []byte("first"), false, func() error { return nil }); !errors.Is(err, fs.ErrExist) {
		t.Fatalf("acknowledged mismatched content when MOVE was unavailable: %v", err)
	}
	if finalPuts.Load() != 1 {
		t.Fatalf("expected one conditional PUT to the final name: %d", finalPuts.Load())
	}
}

func TestRedirectDoesNotForwardWebDAVRequests(t *testing.T) {
	var redirected atomic.Bool
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		redirected.Store(true)
		w.WriteHeader(http.StatusOK)
	}))
	defer target.Close()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target.URL, http.StatusTemporaryRedirect)
	}))
	defer server.Close()
	remote, err := Open(t.Context(), server.URL, "user", "secret")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := remote.Get("lists/vault.json", 4096); err == nil || redirected.Load() {
		t.Fatalf("accepted a redirect outside the configured collection: %v", err)
	}
}
