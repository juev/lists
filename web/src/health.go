package main

import (
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"time"
)

// R144: a container checks its own listener, even if it bound a wildcard.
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
	client := http.Client{
		Timeout:   5 * time.Second,
		Transport: &http.Transport{},
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	defer client.CloseIdleConnections()
	res, err := client.Get("http://" + net.JoinHostPort(host, port) + "/healthz")
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("unexpected status: %s", res.Status)
	}
	return nil
}

func main() {
	if len(os.Args) < 2 || os.Args[1] != "healthcheck" {
		log.Fatal("lists-web: only the healthcheck command is available in the Go port")
	}
	addr := os.Getenv("LISTS_WEB_LISTEN")
	if addr == "" {
		addr = "127.0.0.1:8080"
	}
	if err := checkHealth(addr); err != nil {
		log.Fatalf("lists-web: healthcheck: %v", err)
	}
}
