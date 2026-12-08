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
	"strings"
	"syscall"
	"time"
)

func servePasswordWeb(ctx context.Context, listener net.Listener, dir, password string, secure bool) error {
	defer listener.Close()
	addr, ok := listener.Addr().(*net.TCPAddr)
	if !ok || !addr.IP.IsLoopback() || password == "" {
		return errors.New("the Go port currently requires a loopback listener and LISTS_WEB_PASSWORD")
	}
	openCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	db, err := openExistingStore(openCtx, dir)
	if err != nil {
		return err
	}
	defer db.Close()
	srv := &http.Server{Handler: webRoutes("development", db, dir, password, secure), ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout: 10 * time.Second, WriteTimeout: 15 * time.Second, IdleTimeout: 60 * time.Second}
	stop := context.AfterFunc(ctx, func() { _ = srv.Close() })
	defer stop()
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
	if sync := os.Getenv("LISTS_SYNC"); sync != "" && sync != "off" {
		log.Fatal("lists-web: Go sync is not available; LISTS_SYNC must be off")
	}
	if os.Getenv("LISTS_OIDC_ISSUER") != "" || os.Getenv("LISTS_TRUST_PROXY") == "1" {
		log.Fatal("lists-web: Go OIDC and trusted-proxy mode are not available")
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
	if err := servePasswordWeb(ctx, listener, dir, os.Getenv("LISTS_WEB_PASSWORD"),
		strings.HasPrefix(strings.ToLower(os.Getenv("LISTS_WEB_URL")), "https://")); err != nil {
		log.Fatalf("lists-web: %v", err)
	}
}
