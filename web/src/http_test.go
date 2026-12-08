package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/juev/lists/core"
)

func TestPublicRoutes(t *testing.T) {
	h := publicRoutes(nil, nil, newPreviewAuth("", false), false)
	for _, c := range []struct{ path, contentType string }{
		{"/", "text/html; charset=utf-8"}, {"/healthz", "text/plain; charset=utf-8"},
		{"/manifest.json", "application/manifest+json"}, {"/sw.js", "text/javascript; charset=utf-8"},
		{"/favicon.ico", "image/png"}, {"/apple-touch-icon.png", "image/png"}, {"/icon.svg", "image/svg+xml"},
	} {
		res := httptest.NewRecorder()
		h.ServeHTTP(res, httptest.NewRequest(http.MethodGet, c.path, nil))
		if res.Code != 200 || res.Header().Get("Content-Type") != c.contentType || res.Body.Len() == 0 {
			t.Errorf("%s: status %d, MIME %q, %d bytes", c.path, res.Code, res.Header().Get("Content-Type"), res.Body.Len())
		}
		if res.Header().Get("Cache-Control") != "no-store" || res.Header().Get("X-Content-Type-Options") != "nosniff" || res.Header().Get("Referrer-Policy") != "no-referrer" {
			t.Errorf("%s: missing default response headers", c.path)
		}
		if c.path == "/sw.js" && strings.Join(res.Header().Values("Cache-Control"), ",") != "no-store,no-cache" {
			t.Error("service worker must retain no-store and no-cache")
		}
		if c.path == "/" && (strings.Contains(res.Body.String(), "{{version}}") || !strings.Contains(res.Header().Get("Content-Security-Policy"), "frame-ancestors 'none'")) {
			t.Error("index missing version substitution or frame policy")
		}
	}
	for _, path := range []string{"/api/tasks", "/api/task", "/api/file", "/api/overview"} {
		res := httptest.NewRecorder()
		h.ServeHTTP(res, httptest.NewRequest(http.MethodGet, "http://localhost"+path, nil))
		if res.Code != 404 {
			t.Fatalf("%s exposed data without an opt-in: status %d", path, res.Code)
		}
	}
}

func TestTaskPreviewRefusesNonLocalHostsAndWrites(t *testing.T) {
	// The directory has no database, so accessing it cannot yield these responses.
	db, err := core.OpenDatabase(t.TempDir(), "ro")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	h := publicRoutes(db, root, newPreviewAuth("", false), false)
	for _, c := range []struct {
		method, host, path string
		status             int
	}{
		{http.MethodGet, "example.com", "/api/tasks?scope=all", http.StatusForbidden},
		{http.MethodPost, "localhost:8080", "/api/tasks?scope=all", http.StatusMethodNotAllowed},
		{http.MethodGet, "[::1]:8080", "/api/tasks?scope=invalid", http.StatusBadRequest},
		{http.MethodGet, "example.com", "/api/file", http.StatusForbidden},
		{http.MethodGet, "example.com", "/api/task", http.StatusForbidden},
		{http.MethodGet, "example.com", "/api/overview", http.StatusForbidden},
		{http.MethodPost, "localhost:8080", "/api/file", http.StatusMethodNotAllowed},
	} {
		req := httptest.NewRequest(c.method, c.path, nil)
		req.Host = c.host
		res := httptest.NewRecorder()
		h.ServeHTTP(res, req)
		if res.Code != c.status || res.Header().Get("Cache-Control") != "no-store" {
			t.Errorf("%s %s: status %d, expected %d", c.method, c.host, res.Code, c.status)
		}
	}
}

func TestHealthChecksOnlyExpectedStatus(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/healthz" {
			w.Header().Set("Location", "/other")
			w.WriteHeader(http.StatusFound)
			return
		}
		_, _ = io.WriteString(w, "ok")
	}))
	defer server.Close()
	if err := checkHealth(server.Listener.Addr().String()); err == nil || !strings.Contains(err.Error(), "302") {
		t.Fatalf("redirect: %v", err)
	}
	ready := httptest.NewServer(publicRoutes(nil, nil, newPreviewAuth("", false), false))
	defer ready.Close()
	if err := checkHealth(ready.Listener.Addr().String()); err != nil {
		t.Fatal(err)
	}
}

func TestPreviewRefusesNonLoopback(t *testing.T) {
	for _, addr := range []string{":8080", "0.0.0.0:8080", "[::]:8080", "example.com:8080"} {
		if err := serve(addr); err == nil || !strings.Contains(err.Error(), "loopback") {
			t.Fatalf("serve(%s): %v", addr, err)
		}
	}
}
