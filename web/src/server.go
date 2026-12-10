package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/juev/lists/web/internal/store"
)

// attachmentLimitMiB is the unit of LISTS_MAX_FILE_MB and LISTS_MAX_TASK_MB.
const attachmentLimitMiB uint64 = 1024 * 1024

// The standalone server bounds every exchange with these. An upload is the one
// streaming path: it may outlive a single window while the body keeps arriving,
// and serveUpload re-arms the read and write deadlines per accepted piece and
// for its reply. A sender that stops making progress still waits no longer than
// the same read window, so the bound is kept rather than removed.
const (
	serverReadTimeout  = 10 * time.Second
	serverWriteTimeout = 15 * time.Second
	serverIdleTimeout  = 60 * time.Second
)

// attachmentLimitsFromEnvironment reads the standalone server's attachment
// limits the way lists-web's megabytes() does: an unset, empty or unreadable
// value keeps the Rust default, zero means no limit, and megabytes that would
// overflow bytes saturate at the largest u64 as Rust's saturating_mul does.
func attachmentLimitsFromEnvironment() store.Limits {
	return store.Limits{
		MaxFile: attachmentLimitFromEnvironment("LISTS_MAX_FILE_MB", store.DefaultMaxFile),
		MaxTask: attachmentLimitFromEnvironment("LISTS_MAX_TASK_MB", store.DefaultMaxTask),
	}
}

func attachmentLimitFromEnvironment(name string, fallback uint64) uint64 {
	value := os.Getenv(name)
	if value == "" {
		return fallback
	}
	// Rust's u64 parser accepts a leading plus sign; strconv.ParseUint does not.
	megabytes, err := strconv.ParseUint(strings.TrimPrefix(value, "+"), 10, 64)
	if err != nil {
		return fallback
	}
	if megabytes > ^uint64(0)/attachmentLimitMiB {
		return ^uint64(0)
	}
	return megabytes * attachmentLimitMiB
}

func serveWeb(ctx context.Context, listener net.Listener, dir string, auth webAuthConfig, syncConfig webSyncConfig) error {
	defer listener.Close()
	if _, ok := listener.Addr().(*net.TCPAddr); !ok {
		return errors.New("lists-web requires a TCP listener")
	}
	if auth.password == "" && auth.oidc == nil {
		return errors.New("set LISTS_WEB_PASSWORD or configure LISTS_OIDC_*")
	}
	openCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	// R150: a malformed api-tokens.json must stop the server rather than
	// silently run with an empty list, as Tokens::open does in Rust.
	tokens, err := openAPITokens(dir)
	if err != nil {
		return err
	}
	db, err := openServerStore(openCtx, dir)
	if err != nil {
		return err
	}
	defer db.Close()
	if err := syncConfig.prepare(openCtx, db); err != nil {
		return err
	}
	// R140: the environment is the only place the standalone server takes its
	// limits from, so a removed variable brings its default back, as lists-web
	// does when it opens the store. The process then keeps this pair pinned,
	// like Rust's Store does; a later write by another process never changes
	// what this one enforces.
	limits := attachmentLimitsFromEnvironment()
	if err := store.SetAttachmentLimits(openCtx, db, limits); err != nil {
		return err
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return err
	}
	defer root.Close()
	push, err := openPushRegistry(root)
	if err != nil {
		return err
	}
	workerCtx, stopWorkers := context.WithCancel(ctx)
	defer stopWorkers()
	exchange := newWebSyncRuntime(workerCtx, db, root, syncConfig, limits.MaxFile)
	if exchange != nil {
		if syncConfig.ntfy != nil {
			exchange.nudges, err = openSyncNudges(workerCtx, openCtx, db, syncConfig.ntfy)
			if err != nil {
				return err
			}
		}
		done := make(chan struct{})
		go func() {
			defer close(done)
			exchange.run(webSyncQuiet, webSyncInterval)
		}()
		defer func() {
			stopWorkers()
			<-done
		}()
	}
	srv := &http.Server{Handler: webRoutesWithTokens("development", db, dir, auth, limits, tokens, nil, push, exchange), ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout: serverReadTimeout, WriteTimeout: serverWriteTimeout, IdleTimeout: serverIdleTimeout}
	stop := context.AfterFunc(ctx, func() { _ = srv.Close() })
	defer stop()
	notifyDone := make(chan struct{})
	go func() {
		defer close(notifyDone)
		push.run(workerCtx, db)
	}()
	defer func() {
		stopWorkers()
		<-notifyDone
	}()
	fmt.Printf("lists-web: http://%s\n", listener.Addr())
	err = srv.Serve(listener)
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}

func main() {
	addr := os.Getenv("LISTS_WEB_LISTEN")
	if addr == "" {
		addr = "127.0.0.1:8080"
	}
	if len(os.Args) > 1 && os.Args[1] == "healthcheck" {
		if err := checkHealth(addr); err != nil {
			log.Fatalf("lists-web: healthcheck: %v", err)
		}
		return
	}
	syncConfig, err := parseWebSyncConfig(os.Getenv)
	if err != nil {
		log.Fatalf("lists-web: %v", err)
	}
	publicURL := os.Getenv("LISTS_WEB_URL")
	auth := webAuthConfig{
		password:   os.Getenv("LISTS_WEB_PASSWORD"),
		secure:     strings.HasPrefix(strings.ToLower(publicURL), "https://"),
		trustProxy: os.Getenv("LISTS_TRUST_PROXY") == "1",
	}
	if issuer := os.Getenv("LISTS_OIDC_ISSUER"); issuer != "" {
		login, err := newOIDCLogin(issuer, publicURL, os.Getenv("LISTS_OIDC_CLIENT_ID"),
			os.Getenv("LISTS_OIDC_CLIENT_SECRET"), os.Getenv("LISTS_OIDC_ALLOW"))
		if err != nil {
			log.Fatalf("lists-web: %v", err)
		}
		auth.oidc = login
	}
	dir := os.Getenv("LISTS_WEB_DATA")
	if dir == "" {
		dir = "lists-data"
	}
	listener, err := net.Listen("tcp", addr)
	if err != nil {
		log.Fatalf("lists-web: %v", err)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := serveWeb(ctx, listener, dir, auth, syncConfig); err != nil {
		log.Fatalf("lists-web: %v", err)
	}
}
