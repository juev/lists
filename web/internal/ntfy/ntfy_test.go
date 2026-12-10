package ntfy

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestNewNormalizesServer(t *testing.T) {
	if got := newClient(t, " \nHTTPS://Example.net:443/push/// ", "secret").Server(); got != "https://Example.net:443/push" {
		t.Errorf("Server() = %q", got)
	}
	if got := newClient(t, " \n ", "secret").Server(); got != "" {
		t.Errorf("empty Server() = %q", got)
	}
	for _, invalid := range []string{
		"/", "example.net", "https:example.net", "ftp://example.net", "https://",
		"https://:443", "https://example.net:65536", "https://example.net:bad",
		"https://example.net?", "https://example.net?a=b", "https://example.net#",
		"https://example.net#anchor", "https://secret@example.net",
	} {
		if _, err := New(invalid, "secret"); err == nil || strings.Contains(err.Error(), "secret") {
			t.Errorf("New(%q): expected a validation error without credentials, got %v", invalid, err)
		}
	}
}

func TestHTTPOrigin(t *testing.T) {
	for _, tc := range []struct {
		server, endpoint string
		same             bool
	}{
		{"https://Example.NET/base", "https://example.net:443/topic", true},
		{"http://example.net:080", "http://example.net/topic", true},
		{"https://example.net", "http://example.net:443/topic", false},
		{"https://example.net", "https://example.net:80/topic", false},
		{"https://example.net", "https://example.net.other.net/topic", false},
		{"https://i.example.net", "https://İ.example.net/topic", false},
		{"http://[::1]:80", "http://[0:0:0:0:0:0:0:1]/topic", true},
		{"http://[fe80::1%25en0]", "http://[fe80::1%25EN0]/topic", false},
	} {
		_, own := parseURL(tc.server)
		_, peer := parseURL(tc.endpoint)
		if (peer == own) != tc.same {
			t.Errorf("origin match for %q and %q = %t", tc.server, tc.endpoint, peer == own)
		}
	}
}

func TestSendWireAndRefusal(t *testing.T) {
	var allowed, outsider atomic.Int32
	foreign := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/distributor" || r.URL.RawQuery != "key=a%2Bb" {
			t.Errorf("unexpected foreign request: %s", r.URL)
		}
		checkPost(t, r, "")
		outsider.Add(1)
		w.WriteHeader(http.StatusUnauthorized)
	}))
	defer foreign.Close()
	home := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		checkPost(t, r, "Bearer secret")
		switch r.URL.Path {
		case "/allow":
			allowed.Add(1)
			w.WriteHeader(http.StatusNoContent)
		case "/deny":
			w.WriteHeader(http.StatusForbidden)
		case "/redirect":
			http.Redirect(w, r, foreign.URL+"/redirect-target", http.StatusTemporaryRedirect)
		case "/local-redirect":
			http.Redirect(w, r, "/redirect-target", http.StatusTemporaryRedirect)
		case "/error":
			w.WriteHeader(http.StatusInternalServerError)
		case "/disconnect":
			panic(http.ErrAbortHandler)
		default:
			t.Errorf("unexpected home request: %s", r.URL)
		}
	}))
	defer home.Close()
	client := newClient(t, home.URL+"/own/path/", " secret ")
	var states []bool
	state := func(refused bool) { states = append(states, refused) }
	peer := foreign.URL + "/distributor?key=a%2Bb"
	client.Send(t.Context(), "sender", []string{
		home.URL + "/allow", home.URL + "/allow", home.URL + "/deny",
		home.URL + "/redirect", home.URL + "/local-redirect", peer,
		strings.Replace(home.URL, "://", "://user:pass@", 1) + "/deny",
		"file:///tmp/not-an-endpoint", "/relative",
	}, state)
	if allowed.Load() != 1 || outsider.Load() != 1 || !slices.Equal(states, []bool{true}) {
		t.Fatalf("batch: allow requests=%d, foreign requests=%d, states=%v", allowed.Load(), outsider.Load(), states)
	}
	for range 2 {
		client.Send(t.Context(), "sender", []string{home.URL + "/error", home.URL + "/disconnect", peer}, state)
	}
	if !slices.Equal(states, []bool{true}) {
		t.Fatalf("failed batches changed refusal state: %v", states)
	}
	client.Send(t.Context(), "sender", []string{home.URL + "/allow"}, state)
	if !slices.Equal(states, []bool{true, false}) {
		t.Fatalf("successful retry did not clear refusal: %v", states)
	}

	anonymous := newClient(t, "", "unused")
	anonymous.Send(t.Context(), "sender", []string{peer}, state)
	if outsider.Load() != 4 || !slices.Equal(states, []bool{true, false}) {
		t.Fatalf("empty server: foreign requests=%d, states=%v", outsider.Load(), states)
	}
}

func TestSendLimitsConcurrentRequests(t *testing.T) {
	requests := 2*sendConcurrency + 1
	arrived := make(chan struct{}, requests)
	release := make(chan struct{})
	var counts sync.Mutex
	active, peak := 0, 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		counts.Lock()
		active++
		peak = max(peak, active)
		counts.Unlock()
		defer func() {
			counts.Lock()
			active--
			counts.Unlock()
		}()
		arrived <- struct{}{}
		select {
		case <-release:
		case <-r.Context().Done():
		}
	}))
	defer server.Close()
	defer func() {
		select {
		case <-release:
		default:
			close(release)
		}
	}()

	endpoints := make([]string, requests)
	for i := range endpoints {
		endpoints[i] = fmt.Sprintf("%s/%d", server.URL, i)
	}
	client := newClient(t, "", "")
	done := make(chan struct{})
	go func() {
		defer close(done)
		client.Send(t.Context(), "sender", endpoints, func(bool) { t.Error("foreign peers changed state") })
	}()
	deadline := time.After(3 * time.Second)
	for range sendConcurrency {
		select {
		case <-arrived:
		case <-deadline:
			t.Fatal("POSTs did not proceed concurrently")
		}
	}
	close(release)
	select {
	case <-done:
	case <-deadline:
		t.Fatal("batch did not finish")
	}
	counts.Lock()
	defer counts.Unlock()
	if peak != sendConcurrency || len(arrived) != requests-sendConcurrency {
		t.Errorf("peak concurrent requests = %d, remaining arrivals = %d", peak, len(arrived))
	}
}

func TestSubscribeWakesForPeerMessagesUntilStreamEnds(t *testing.T) {
	finish := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.RequestURI() != "/push/ab%2Fcd/json" || r.Header.Get("Authorization") != "Bearer secret" {
			t.Errorf("unexpected subscription: %s %s, auth = %q", r.Method, r.URL, r.Header.Get("Authorization"))
		}
		io.WriteString(w, `{"event":"open"}
{"event":"keepalive"}
{"event":"message"
{"event":"message","title":"s\u0065lf"}
{"event":"debug","data":{"event":"message"}}
{"event": "message", "title": "other"}
{"event":"message"}
`)
		w.(http.Flusher).Flush()
		select {
		case <-finish:
		case <-r.Context().Done():
		}
	}))
	defer server.Close()

	client := newClient(t, server.URL+"/push/", "secret")
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	states := make(chan bool, 4)
	wakes := make(chan struct{}, 10)
	done := make(chan bool, 1)
	go func() {
		done <- client.Subscribe(ctx, server.URL+"/push/ab%2Fcd/", "self",
			func(refused bool) { states <- refused }, func() { wakes <- struct{}{} })
	}()
	deadline := time.After(3 * time.Second)
	for range 2 {
		select {
		case <-wakes:
		case <-deadline:
			t.Fatal("did not wake for both messages while the stream was open")
		}
	}
	close(finish)
	select {
	case connected := <-done:
		if !connected || len(wakes) != 0 || len(states) != 1 || <-states {
			t.Fatalf("subscription did not report one success and skip other lines; connected=%t, extra wakes=%d", connected, len(wakes))
		}
	case <-deadline:
		t.Fatal("subscription did not return after end of stream")
	}
}

func TestSubscribeUpdatesStateOnlyOnSuccessOrRefusal(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/allowed/json":
			w.WriteHeader(http.StatusOK)
		case "/unauthorized/json":
			w.WriteHeader(http.StatusUnauthorized)
		case "/forbidden/json":
			w.WriteHeader(http.StatusForbidden)
		case "/redirect/json":
			http.Redirect(w, r, "/redirect-target", http.StatusFound)
		case "/error/json":
			w.WriteHeader(http.StatusInternalServerError)
		default:
			t.Errorf("unexpected subscription: %s", r.URL)
		}
	}))
	defer server.Close()

	client := newClient(t, server.URL, "")
	for _, tc := range []struct {
		path      string
		states    []bool
		connected bool
	}{
		{"/allowed", []bool{false}, true},
		{"/unauthorized", []bool{true}, false},
		{"/forbidden", []bool{true}, false},
		{"/redirect", nil, false},
		{"/error", nil, false},
	} {
		var states []bool
		got := client.Subscribe(t.Context(), server.URL+tc.path, "self",
			func(refused bool) { states = append(states, refused) }, func() { t.Error("unexpected wake") })
		if got != tc.connected || !slices.Equal(states, tc.states) {
			t.Errorf("%s: connected=%t, states=%v; want %t, %v", tc.path, got, states, tc.connected, tc.states)
		}
	}
}

func TestSubscribeBoundsIdleAndOversizedStreams(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.(http.Flusher).Flush()
		if r.URL.Path == "/long-line/json" {
			io.WriteString(w, strings.Repeat("x", 2*bufio.MaxScanTokenSize)+"\n"+`{"event":"message"}`+"\n")
		}
		<-r.Context().Done()
	}))
	defer server.Close()

	client := newClient(t, server.URL, "")
	client.idleTimeout = 150 * time.Millisecond
	for _, path := range []string{"/idle", "/long-line"} {
		ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
		wakes := 0
		got := client.Subscribe(ctx, server.URL+path, "self", func(refused bool) {
			if refused {
				t.Error("not an auth refusal")
			}
		}, func() { wakes++ })
		endedBeforeDeadline := ctx.Err() == nil
		cancel()
		if !got || !endedBeforeDeadline || wakes != 0 {
			t.Errorf("%s: connected=%t, ended before deadline=%t, wakes=%d", path, got, endedBeforeDeadline, wakes)
		}
	}
}

func TestSubscribeCancellationAndForeignOrigin(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if got := r.Header.Get("Authorization"); got != "" {
			t.Errorf("foreign subscription received authorization: %q", got)
		}
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	}))
	defer server.Close()

	client := newClient(t, "http://127.0.0.1:1", "secret")
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	started := make(chan struct{})
	done := make(chan bool, 1)
	go func() {
		done <- client.Subscribe(ctx, server.URL+"/topic", "self", func(refused bool) {
			if refused {
				t.Error("not an auth refusal")
			}
			close(started)
		}, func() { t.Error("unexpected wake") })
	}()
	deadline := time.After(3 * time.Second)
	select {
	case <-started:
	case <-deadline:
		t.Fatal("subscription did not connect")
	}
	cancel()
	select {
	case connected := <-done:
		if !connected {
			t.Error("cancellation lost the established status")
		}
	case <-deadline:
		t.Fatal("cancellation did not end the stream")
	}
}

func newClient(t *testing.T, server, token string) *Client {
	t.Helper()
	client, err := New(server, token)
	if err != nil {
		t.Fatal(err)
	}
	return client
}

func checkPost(t *testing.T, r *http.Request, auth string) {
	t.Helper()
	body, err := io.ReadAll(r.Body)
	if r.Method != http.MethodPost || string(body) != "sync" || err != nil ||
		r.Header.Get("X-Title") != "sender" || r.Header.Get("Authorization") != auth {
		t.Errorf("unexpected POST: method=%s body=%q read error=%v X-Title=%q Authorization=%q",
			r.Method, body, err, r.Header.Get("X-Title"), r.Header.Get("Authorization"))
	}
}
