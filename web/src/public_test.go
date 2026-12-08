package main

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

func TestPublicRoutes(t *testing.T) {
	h := publicRoutes("0.8.10")
	for _, tc := range []struct{ path, file, contentType, cache string }{
		{"/", "index.html", "text/html; charset=utf-8", "no-store"},
		{"/healthz", "", "text/plain; charset=utf-8", "no-store"},
		{"/manifest.json", "manifest.json", "application/manifest+json", "no-store"},
		{"/sw.js", "sw.js", "text/javascript; charset=utf-8", "no-store,no-cache"},
		{"/icon.svg", "icon.svg", "image/svg+xml", "no-store"},
		{"/icon-32.png", "icon-32.png", "image/png", "no-store"},
		{"/favicon.ico", "icon-32.png", "image/png", "no-store"},
		{"/icon-180.png", "icon-180.png", "image/png", "no-store"},
		{"/apple-touch-icon.png", "icon-180.png", "image/png", "no-store"},
		{"/icon-192.png", "icon-192.png", "image/png", "no-store"},
		{"/icon-512.png", "icon-512.png", "image/png", "no-store"},
	} {
		t.Run(tc.path, func(t *testing.T) {
			w := httptest.NewRecorder()
			h.ServeHTTP(w, httptest.NewRequest(http.MethodGet, tc.path+"?v=1", nil))
			if w.Code != http.StatusOK {
				t.Fatalf("status = %d, want 200", w.Code)
			}
			want := []byte("ok")
			if tc.file != "" {
				var err error
				want, err = os.ReadFile(tc.file)
				if err != nil {
					t.Fatal(err)
				}
			}
			if tc.path == "/" {
				if !bytes.Contains(want, []byte("{{version}}")) {
					t.Fatal("index fixture has no version placeholder")
				}
				want = bytes.ReplaceAll(want, []byte("{{version}}"), []byte("0.8.10"))
				if !strings.Contains(w.Header().Get("Content-Security-Policy"), "frame-ancestors 'none'") {
					t.Error("index must not be framed")
				}
			}
			if !bytes.Equal(w.Body.Bytes(), want) {
				t.Errorf("unexpected response body (%d bytes, want %d)", w.Body.Len(), len(want))
			}
			if got := w.Header().Get("Content-Type"); got != tc.contentType {
				t.Errorf("Content-Type = %q, want %q", got, tc.contentType)
			}
			if got := strings.Join(w.Header().Values("Cache-Control"), ","); got != tc.cache {
				t.Errorf("Cache-Control = %q, want %q", got, tc.cache)
			}
			if w.Header().Get("X-Content-Type-Options") != "nosniff" || w.Header().Get("Referrer-Policy") != "no-referrer" {
				t.Errorf("security headers = %v", w.Header())
			}
		})
	}
}
