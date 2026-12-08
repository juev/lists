package main

import (
	"bytes"
	"context"
	"database/sql"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/juev/lists/core"
)

//go:embed index.html manifest.json sw.js icon.svg icon-*.png
var assets embed.FS

var version = "go-experiment"

const maxRequestBody = 64 << 20

func publicRoutes(db *sql.DB, root *os.Root, auth *previewAuth, write bool) http.Handler {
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
	if db != nil {
		if write && auth.requiresSession() {
			auth.writeDB = db
			routes.HandleFunc("POST /api/call", writableCalls(db, auth.syncPass, auth.syncFailure))
			if auth.tokens != nil {
				routes.HandleFunc("GET /api/tokens", auth.tokens.manage)
				routes.HandleFunc("POST /api/tokens", auth.tokens.manage)
				routes.HandleFunc("POST /api/tokens/revoke", auth.tokens.manage)
			}
			if auth.push != nil {
				routes.HandleFunc("GET /api/notifications/key", auth.push.manage)
				routes.HandleFunc("POST /api/notifications/subscribe", auth.push.manage)
				routes.HandleFunc("POST /api/notifications/unsubscribe", auth.push.manage)
				routes.HandleFunc("POST /api/notifications/test", auth.push.manage)
			}
			if root != nil {
				routes.HandleFunc("POST /api/upload", func(w http.ResponseWriter, r *http.Request) {
					uploadAttachment(w, r, db, root)
				})
				routes.HandleFunc("POST /api/import", func(w http.ResponseWriter, r *http.Request) {
					importFile(w, r, db, root)
				})
			}
		}
		routes.HandleFunc("GET /api/tasks", func(w http.ResponseWriter, r *http.Request) {
			scope := r.URL.Query().Get("scope")
			tasks, err := core.Tasks(r.Context(), db, scope, browserNow(r))
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			if err != nil {
				status, msg := http.StatusInternalServerError, "could not read tasks"
				if errors.Is(err, core.ErrBadScope) {
					status, msg = http.StatusBadRequest, "bad scope"
				} else if errors.Is(err, sql.ErrNoRows) {
					status = http.StatusNotFound
					kind, id, _ := strings.Cut(scope, ":")
					if scope == "inbox" {
						kind, id = "list", "inbox"
					}
					msg = "not found: " + kind + " " + id
				}
				w.WriteHeader(status)
				_ = json.NewEncoder(w).Encode(map[string]string{"error": msg})
				return
			}
			_ = json.NewEncoder(w).Encode(tasks)
		})
		if root != nil {
			routes.HandleFunc("GET /api/overview", func(w http.ResponseWriter, r *http.Request) {
				overview, err := core.ReadOverview(r.Context(), db, root, browserNow(r))
				w.Header().Set("Content-Type", "application/json; charset=utf-8")
				if err != nil {
					w.WriteHeader(http.StatusInternalServerError)
					_ = json.NewEncoder(w).Encode(map[string]string{"error": "could not read overview"})
					return
				}
				_ = json.NewEncoder(w).Encode(overview)
			})
			routes.HandleFunc("GET /api/task", func(w http.ResponseWriter, r *http.Request) {
				serveTaskDetail(w, r, db, root)
			})
			routes.HandleFunc("GET /api/file", func(w http.ResponseWriter, r *http.Request) {
				serveAttachment(w, r, db, root)
			})
			routes.HandleFunc("GET /api/export", func(w http.ResponseWriter, r *http.Request) {
				exportFile(w, r, db, root)
			})
		}
	}
	protected := localPreview(auth.guard(routes))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		if strings.HasPrefix(r.URL.Path, "/api/") || strings.HasPrefix(r.URL.Path, "/auth/") {
			protected.ServeHTTP(w, r)
			return
		}
		routes.ServeHTTP(w, r)
	})
}

func readRequestBody(w http.ResponseWriter, r *http.Request, limit int64) ([]byte, bool) {
	if r.ContentLength > limit {
		authError(w, http.StatusRequestEntityTooLarge, "too large")
		return nil, false
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, limit))
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			authError(w, http.StatusRequestEntityTooLarge, "too large")
		} else {
			authError(w, http.StatusBadRequest, "could not read request")
		}
		return nil, false
	}
	return body, true
}

func importFile(w http.ResponseWriter, r *http.Request, db *sql.DB, root *os.Root) {
	if missingWriteMarker(r) {
		authError(w, http.StatusBadRequest, "missing X-Lists header")
		return
	}
	body, ok := readRequestBody(w, r, maxRequestBody)
	if !ok {
		return
	}
	report, err := core.ImportFile(r.Context(), db, root, r.URL.Query().Get("name"), body, time.Now())
	if err != nil {
		var pathErr *os.PathError
		if errors.As(err, &pathErr) {
			authError(w, http.StatusInternalServerError, "could not access import storage")
		} else {
			authError(w, http.StatusBadRequest, "invalid: "+err.Error())
		}
		return
	}
	if report.Notes == nil {
		report.Notes = []string{}
	}
	jsonReply(w, http.StatusOK, map[string]any{"source": report.Source, "lists": report.Lists, "tasks": report.Tasks, "attachments": report.Attachments, "notes": report.Notes})
}

func exportFile(w http.ResponseWriter, r *http.Request, db *sql.DB, root *os.Root) {
	q, ctx, now := r.URL.Query(), r.Context(), time.Now()
	list := q.Get("list")
	contentType, ext := "application/json", "json"
	var body bytes.Buffer
	var err error
	if q.Get("format") == "markdown" {
		contentType, ext = "text/markdown; charset=utf-8", "md"
		err = core.ExportMarkdown(ctx, db, &body, list, now)
	} else {
		err = core.ExportJSON(ctx, db, root, &body, list, now)
	}
	if errors.Is(err, core.ErrExportList) {
		authError(w, http.StatusNotFound, "not found: list "+list)
		return
	}
	if err != nil {
		authError(w, http.StatusInternalServerError, "could not export lists")
		return
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="Lists-%s.%s"`, now.Format("2006-01-02"), ext))
	_, _ = w.Write(body.Bytes())
}

func browserNow(r *http.Request) time.Time {
	now := time.Now()
	if zone, err := strconv.Atoi(strings.TrimSpace(r.Header.Get("X-Lists-Zone"))); err == nil && zone >= -840 && zone <= 840 {
		return now.In(time.FixedZone("browser", zone*60))
	}
	return now
}

func localPreview(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		host, _, err := net.SplitHostPort(r.Host)
		if err != nil {
			host = strings.Trim(r.Host, "[]")
		}
		if host != "localhost" && !net.ParseIP(host).IsLoopback() {
			http.Error(w, "loopback Host required", http.StatusForbidden)
			return
		}
		next(w, r)
	}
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
	auth, err := previewAuthFromEnv()
	if err != nil {
		return err
	}
	data := os.Getenv("LISTS_GO_PREVIEW_DATA")
	write := os.Getenv("LISTS_GO_PREVIEW_WRITE") == "1"
	if write && (data == "" || !auth.requiresSession()) {
		return errors.New("Go preview writes require a data directory and password or OIDC")
	}
	transport := os.Getenv("LISTS_SYNC")
	var location string
	switch transport {
	case "", "off":
	case "folder":
		location = os.Getenv("LISTS_SYNC_PATH")
		auth.syncFailure = "folder synchronization failed"
	case "webdav":
		location = os.Getenv("LISTS_SYNC_URL")
		auth.syncFailure = "WebDAV synchronization failed"
	case "caldav":
		location = os.Getenv("LISTS_SYNC_URL")
		auth.syncFailure = "CalDAV synchronization failed"
	default:
		return errors.New("the Go preview only supports folder, WebDAV, CalDAV or off")
	}
	if auth.syncFailure != "" && (!write || location == "") {
		return errors.New("Go sync requires an authenticated writable store and a sync location")
	}
	var db *sql.DB
	var root *os.Root
	if data != "" {
		root, err = os.OpenRoot(data)
		if err != nil {
			return err
		}
		defer root.Close()
		mode := "ro"
		if write {
			mode = "rw"
			info, err := root.Lstat("lists.sqlite")
			switch {
			case errors.Is(err, os.ErrNotExist):
				if err := core.InitializeDatabase(context.Background(), data, time.Now()); err != nil {
					return err
				}
			case err != nil:
				return err
			case !info.Mode().IsRegular():
				return errors.New("the Lists database must be a regular file")
			}
		}
		db, err = core.OpenDatabase(data, mode)
		if err != nil {
			return err
		}
		defer db.Close()
		if write {
			if err := core.MigrateDatabase(context.Background(), db, root, time.Now()); err != nil {
				return err
			}
			auth.tokens, err = openTokens(root)
			if err != nil {
				return err
			}
			auth.push, err = openPush(root)
			if err != nil {
				return err
			}
			for _, value := range []string{os.Getenv("LISTS_VAPID_SUBJECT"), os.Getenv("LISTS_WEB_URL")} {
				if value != "" {
					auth.push.subject = value
					break
				}
			}
		} else if err := db.Ping(); err != nil {
			return err
		}
	}
	listener, err := net.Listen("tcp", net.JoinHostPort(host, port))
	if err != nil {
		return err
	}
	ctx, cancel := context.WithCancel(context.Background())
	var workers sync.WaitGroup
	defer func() { cancel(); workers.Wait() }()
	if auth.push != nil {
		workers.Go(func() { auth.push.run(ctx, db) })
	}
	if location != "" {
		gate := make(chan struct{}, 1)
		user, password := os.Getenv("LISTS_SYNC_USER"), os.Getenv("LISTS_SYNC_PASSWORD")
		passphrase := os.Getenv("LISTS_SYNC_PASSPHRASE")
		period := 2 * time.Second
		if transport != "folder" {
			period = time.Minute
		}
		auth.syncPass = func(ctx context.Context) (core.SyncReport, error) {
			select {
			case gate <- struct{}{}:
				defer func() { <-gate }()
			case <-ctx.Done():
				return core.SyncReport{}, ctx.Err()
			}
			switch transport {
			case "webdav":
				return core.SyncWebDAV(ctx, db, root, location, user, password, passphrase, time.Now())
			case "caldav":
				return core.SyncCalDAV(ctx, db, root, location, user, password, time.Now())
			default:
				return core.SyncFolder(ctx, db, root, location, passphrase, time.Now())
			}
		}
		workers.Go(func() { runSync(ctx, period, auth.syncPass) })
	}
	s := http.Server{Handler: publicRoutes(db, root, auth, write), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 5 * time.Second, WriteTimeout: 5 * time.Second}
	return s.Serve(listener)
}

func runSync(ctx context.Context, period time.Duration, pass func(context.Context) (core.SyncReport, error)) {
	// shortcut: scan on every tick, add change detection before using large folder vaults.
	timer := time.NewTimer(period)
	defer timer.Stop()
	for ctx.Err() == nil {
		_, _ = pass(ctx) // The overview reads the saved status.
		timer.Reset(period)
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
		}
	}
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
