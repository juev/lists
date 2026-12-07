package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestPublicRoutes(t *testing.T) {
	h := publicRoutes()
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
	res := httptest.NewRecorder()
	h.ServeHTTP(res, httptest.NewRequest(http.MethodGet, "/api/tasks", nil))
	if res.Code != 404 {
		t.Fatalf("unported API did not fail closed: status %d", res.Code)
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
	ready := httptest.NewServer(publicRoutes())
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
