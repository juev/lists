package main

import (
	"embed"
	"net/http"
	"strings"
)

//go:embed index.html manifest.json sw.js icon.svg icon-*.png
var publicAssets embed.FS

func publicRoutes(version string) *http.ServeMux {
	routes := http.NewServeMux()
	respond := func(path, contentType, policy string, body []byte) {
		routes.HandleFunc("GET "+path, func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", contentType)
			w.Header().Set("Cache-Control", "no-store")
			if path == "/sw.js" {
				w.Header().Add("Cache-Control", "no-cache")
			}
			w.Header().Set("X-Content-Type-Options", "nosniff")
			w.Header().Set("Referrer-Policy", "no-referrer")
			if policy != "" {
				w.Header().Set("Content-Security-Policy", policy)
			}
			_, _ = w.Write(body)
		})
	}
	asset := func(path, file, contentType string) {
		body, err := publicAssets.ReadFile(file)
		if err != nil {
			panic(err) // Only files embedded at build time are registered.
		}
		policy := ""
		if path == "/{$}" {
			body = []byte(strings.ReplaceAll(string(body), "{{version}}", version))
			policy = "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; frame-ancestors 'none'"
		}
		respond(path, contentType, policy, body)
	}
	asset("/{$}", "index.html", "text/html; charset=utf-8")
	asset("/manifest.json", "manifest.json", "application/manifest+json")
	asset("/sw.js", "sw.js", "text/javascript; charset=utf-8")
	asset("/icon.svg", "icon.svg", "image/svg+xml")
	for _, name := range []string{"icon-32.png", "icon-180.png", "icon-192.png", "icon-512.png"} {
		asset("/"+name, name, "image/png")
	}
	asset("/favicon.ico", "icon-32.png", "image/png")
	asset("/apple-touch-icon.png", "icon-180.png", "image/png")
	respond("/healthz", "text/plain; charset=utf-8", "", []byte("ok"))
	return routes
}
