package main

import (
	"context"
	"net"
	"net/http"
	"testing"
	"time"
)

func TestPasswordServerStartsWithExistingStore(t *testing.T) {
	_, _, dir, id := taskStore(t)
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	done := make(chan error, 1)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	go func() { done <- servePasswordWeb(ctx, listener, dir, "fixture-only", false) }()
	base := "http://" + listener.Addr().String()
	client := http.Client{Transport: &http.Transport{}}
	defer client.CloseIdleConnections()
	req, err := http.NewRequestWithContext(ctx, "GET", base+"/api/tasks?scope=all", nil)
	if err != nil {
		t.Fatal(err)
	}
	res, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("server exposed %s or refused the route: HTTP %d", id, res.StatusCode)
	}
	cancel()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}
