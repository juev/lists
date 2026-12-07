package main

import (
	"embed"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"strings"
	"time"
)

//go:embed index.html manifest.json sw.js icon.svg icon-*.png
var assets embed.FS

var version = "go-experiment"

func publicRoutes() http.Handler {
	routes := http.NewServeMux()
	asset := func(path, name, contentType string) {
		body, err := assets.ReadFile(name)
		if err != nil {
			panic(err) // All of these files must be present at build time.
		}
		if path == "/{$}" {
			body = []byte(strings.ReplaceAll(string(body), "{{version}}", version))
		}
		routes.HandleFunc("GET "+path, func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", contentType)
			if path == "/{$}" {
				w.Header().Set("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; frame-ancestors 'none'")
			}
			if path == "/sw.js" {
				w.Header().Add("Cache-Control", "no-cache")
			}
			_, _ = w.Write(body)
		})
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
	routes.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		_, _ = io.WriteString(w, "ok")
	})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		routes.ServeHTTP(w, r)
	})
}

func checkHealth(addr string) error {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return err
	}
	switch host {
	case "", "0.0.0.0":
		host = "127.0.0.1"
	case "::":
		host = "::1"
	}
	client := http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{}, CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	defer client.CloseIdleConnections()
	res, err := client.Get("http://" + net.JoinHostPort(host, port) + "/healthz")
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("healthcheck: %s", res.Status)
	}
	return nil
}

func serve(addr string) error {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return err
	}
	if host == "localhost" {
		host = "127.0.0.1"
	}
	if !net.ParseIP(host).IsLoopback() {
		return fmt.Errorf("the Go preview can only listen on loopback: %q", addr)
	}
	s := http.Server{Addr: net.JoinHostPort(host, port), Handler: publicRoutes(), ReadHeaderTimeout: 5 * time.Second, WriteTimeout: 5 * time.Second}
	return s.ListenAndServe()
}

func main() {
	addr := os.Getenv("LISTS_WEB_LISTEN")
	if addr == "" {
		addr = "127.0.0.1:8080"
	}
	if len(os.Args) > 1 && os.Args[1] == "healthcheck" {
		if err := checkHealth(addr); err != nil {
			log.Fatal(err)
		}
		return
	}
	log.Fatal(serve(addr))
}
