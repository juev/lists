package main

import (
	"context"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// S19, S22, S27 and S41: a local edit on either standalone server wakes the
// other over its authenticated ntfy subscription. Neither DAV mode has a
// folder watcher. CalDAV publishes the shared topic as the C22 property.
func TestStandaloneNudgesInterop(t *testing.T) {
	cli := importOracle(t)
	rustWeb, dav := os.Getenv("LISTS_RUST_WEB"), os.Getenv("LISTS_RUST_WEBDAV")
	if rustWeb == "" || dav == "" {
		t.Skip("set LISTS_RUST_WEB and LISTS_RUST_WEBDAV to the compiled Rust binaries")
	}
	goWeb := buildStandaloneGoWeb(t)
	for _, mode := range []string{"webdav", "caldav"} {
		t.Run(mode, func(t *testing.T) {
			testStandaloneNudgesInterop(t, goWeb, rustWeb, cli, dav, mode)
		})
	}
}

func testStandaloneNudgesInterop(t *testing.T, goWeb, rustWeb, cli, dav, mode string) {
	t.Helper()
	remote := t.TempDir()
	collection := filepath.Join(remote, "collection")
	if err := os.Mkdir(collection, 0700); err != nil {
		t.Fatal(err)
	}
	upstream := startRustWebDAV(t, dav, remote)
	var rustPasses, goPasses atomic.Int64
	rustAddress := watchNudgeInteropDAV(t, upstream, mode, &rustPasses)
	goAddress := watchNudgeInteropDAV(t, upstream, mode, &goPasses)
	rust := standaloneSyncRust(t, cli, "secret", "")

	goDir, rustDir := t.TempDir(), t.TempDir()
	const seedTitle = "Task from before the servers started"
	seedID := strings.TrimSpace(rust(goDir, "add", seedTitle))
	rust(goDir, mode, goAddress, "user")
	rust(goDir, "sync")
	rust(rustDir, "list")
	// Fix the order of the initial topics so Rust can publish first and Go
	// has to adopt its topic without waiting for another Rust pass.
	const topic = "00000000000000000000000000000000"
	execStoreSQL(t, rustDir, `INSERT INTO meta(key,value) VALUES ('push_topic','`+topic+`')`)
	execStoreSQL(t, goDir, `INSERT INTO meta(key,value) VALUES ('push_topic','ffffffffffffffffffffffffffffffff')`,
		`DELETE FROM meta WHERE key='sync_ok'`)

	device := func(dir string) string {
		t.Helper()
		return syncMergeText(t, importOpen(t, dir), `SELECT value FROM meta WHERE key='device'`)
	}
	const rustToken, goToken = "tk_fixture_rust", "tk_fixture_go"
	rustDevice, goDevice := device(rustDir), device(goDir)
	devices := map[string]nudgeInteropDevice{
		rustToken: {rustDevice, &rustPasses},
		goToken:   {goDevice, &goPasses},
	}
	ntfy := startNudgeInteropNTFY(t, topic, devices)

	// This deadline includes startup and both edits: neither receiver can
	// reach the minute-long periodic fallback even if a fixture stalls.
	ctx, cancel := context.WithTimeout(t.Context(), 50*time.Second)
	defer cancel()
	start := func(binary, dir, address, token string) nudgeInteropPeer {
		t.Helper()
		process := startWebProcess(t, binary, dir, map[string]string{
			"LISTS_SYNC": mode, "LISTS_SYNC_URL": address,
			"LISTS_SYNC_USER": "user", "LISTS_SYNC_PASSWORD": "secret",
			"LISTS_PUSH_SERVER": ntfy.base, "LISTS_PUSH_TOKEN": token,
		})
		return nudgeInteropPeer{process.base, webLogin(t, ctx, process.base, dir)}
	}
	published := func(device string) bool {
		t.Helper()
		if mode == "caldav" {
			return nudgeInteropCalDAVTopic(t, collection, device) == ntfy.base+"/"+topic
		}
		body, err := os.ReadFile(filepath.Join(collection, "lists", "push", device+".json"))
		if os.IsNotExist(err) {
			return false
		}
		if err != nil {
			t.Fatal(err)
		}
		var record struct {
			Version int `json:"v"`
			URL     string
		}
		return json.Unmarshal(body, &record) == nil && record.Version == 1 && record.URL == ntfy.base+"/"+topic
	}
	rustPeer := start(rustWeb, rustDir, rustAddress, rustToken)
	waitForStandaloneSync(t, "Rust startup pull and topic publication", func() bool {
		return rustPeer.synced(t, ctx) && rustPeer.hasTask(t, ctx, seedID, seedTitle) && published(rustDevice)
	})

	goPeer := start(goWeb, goDir, goAddress, goToken)
	waitForStandaloneSync(t, "Go startup and both authenticated subscribers on the shared topic", func() bool {
		return goPeer.synced(t, ctx) && published(goDevice) && published(rustDevice) &&
			ntfy.listening(topic, rustToken, goToken)
	})

	deliver := func(direction string, sender, receiver nudgeInteropPeer, device nudgeInteropDevice, title string) {
		t.Helper()
		delivery, cancel := context.WithTimeout(ctx, 15*time.Second)
		defer cancel()
		passesBeforeEdit := device.passes.Load()
		started := time.Now()
		id := sender.add(t, delivery, title)
		var post nudgeInteropPost
		select {
		case post = <-ntfy.posts:
			if post.title != device.id {
				t.Fatalf("%s: nudge title %q, want sender device %q", direction, post.title, device.id)
			}
			if post.senderPasses <= passesBeforeEdit {
				t.Fatalf("%s: sender posted without a recorded DAV field pass", direction)
			}
		case <-delivery.Done():
			t.Fatalf("%s: no authenticated nudge: %v", direction, delivery.Err())
		}
		waitForStandaloneSync(t, direction+" delivery without a receiver-side trigger", func() bool {
			return receiver.hasTask(t, delivery, id, title)
		})
		t.Logf("%s: receiver read the new task in %s", direction, time.Since(started).Round(time.Millisecond))
		// The sender got its own message on the shared stream. Leave time
		// for either scheduler (including Rust's two-second tick) to act.
		quiet := time.NewTimer(max(0, 3*time.Second-time.Since(post.at)))
		defer quiet.Stop()
		select {
		case <-quiet.C:
		case <-delivery.Done():
			t.Fatalf("%s: waiting to rule out self-echo: %v", direction, delivery.Err())
		}
		if got := device.passes.Load(); got != post.senderPasses {
			t.Fatalf("%s: sender touched the DAV field listings again after its own nudge: %d → %d", direction, post.senderPasses, got)
		}
		select {
		case duplicate := <-ntfy.posts:
			t.Fatalf("%s: unexpected second nudge from %q", direction, duplicate.title)
		default:
		}
	}
	deliver("Go to Rust", goPeer, rustPeer, devices[goToken], "Created on the Go server")
	waitForStandaloneSync(t, "Rust to resubscribe before sending", func() bool {
		return ntfy.listening(topic, rustToken, goToken)
	})
	deliver("Rust to Go", rustPeer, goPeer, devices[rustToken], "Created on the Rust server")
}

// Separate loopback DAV URLs let us distinguish requests; both forward to
// the same real DAV collection.
func watchNudgeInteropDAV(t *testing.T, upstream *url.URL, mode string, passes *atomic.Int64) string {
	t.Helper()
	listing := "/collection/lists/log/"
	if mode == "caldav" {
		listing = "/collection/"
	}
	proxy := &httputil.ReverseProxy{Rewrite: func(req *httputil.ProxyRequest) {
		if req.In.Method == "PROPFIND" && req.In.URL.Path == listing && req.In.Header.Get("Depth") == "1" {
			passes.Add(1)
		}
		req.SetURL(upstream)
	}}
	server := httptest.NewServer(proxy)
	t.Cleanup(server.Close)
	return server.URL + "/collection/"
}

func nudgeInteropCalDAVTopic(t *testing.T, collection, device string) string {
	t.Helper()
	body, err := os.ReadFile(filepath.Join(collection, "lists-inbox", ".props"))
	if os.IsNotExist(err) {
		return ""
	}
	if err != nil {
		t.Fatal(err)
	}
	for line := range strings.SplitSeq(string(body), "\n") {
		if value, ok := strings.CutPrefix(line, "push="); ok {
			payload, err := base64.StdEncoding.DecodeString(value)
			var devices map[string]string
			if err == nil && json.Unmarshal(payload, &devices) == nil {
				return devices[device]
			}
		}
	}
	return ""
}

type nudgeInteropPeer struct {
	base    string
	session *http.Cookie
}

func (p nudgeInteropPeer) synced(t *testing.T, ctx context.Context) bool {
	t.Helper()
	status, body := webCall(t, ctx, p.base, http.MethodGet, "/api/overview", p.session, "", "")
	var reply struct {
		Sync struct {
			Configured bool
			LastOK     string
			LastError  *string
		}
	}
	if err := json.Unmarshal(body, &reply); status != http.StatusOK || err != nil || !reply.Sync.Configured {
		t.Fatalf("read sync overview: HTTP %d: %s (%v)", status, body, err)
	}
	if reply.Sync.LastError != nil {
		t.Fatalf("startup sync failed: %s", *reply.Sync.LastError)
	}
	return reply.Sync.LastOK != ""
}

func (p nudgeInteropPeer) add(t *testing.T, ctx context.Context, title string) string {
	t.Helper()
	request, err := json.Marshal(map[string]string{"op": "quickAdd", "scope": "inbox", "text": title})
	if err != nil {
		t.Fatal(err)
	}
	status, body := webCall(t, ctx, p.base, http.MethodPost, "/api/call", p.session, "", string(request))
	var added struct{ ID, Title string }
	if err := json.Unmarshal(body, &added); status != http.StatusOK || err != nil || added.ID == "" || added.Title != title {
		t.Fatalf("add task: HTTP %d: %s (%v)", status, body, err)
	}
	return added.ID
}

func (p nudgeInteropPeer) hasTask(t *testing.T, ctx context.Context, id, title string) bool {
	t.Helper()
	status, body := webCall(t, ctx, p.base, http.MethodGet, "/api/task?id="+url.QueryEscape(id), p.session, "", "")
	if status == http.StatusNotFound {
		return false
	}
	var reply struct{ Task struct{ ID, Title string } }
	if err := json.Unmarshal(body, &reply); status != http.StatusOK || err != nil || reply.Task.ID != id || reply.Task.Title != title {
		t.Fatalf("read task %q: HTTP %d: %s (%v)", title, status, body, err)
	}
	return true
}

type nudgeInteropSubscription struct {
	token, topic string
	events       chan string
}

type nudgeInteropNTFY struct {
	base  string
	posts chan nudgeInteropPost
	mu    sync.Mutex
	open  map[*nudgeInteropSubscription]struct{}
}

type nudgeInteropDevice struct {
	id     string
	passes *atomic.Int64
}

type nudgeInteropPost struct {
	title        string
	at           time.Time
	senderPasses int64
}

func (n *nudgeInteropNTFY) listening(topic string, tokens ...string) bool {
	n.mu.Lock()
	defer n.mu.Unlock()
	for _, token := range tokens {
		found := false
		for s := range n.open {
			found = found || (s.topic == topic && s.token == token)
		}
		if !found {
			return false
		}
	}
	return true
}

func startNudgeInteropNTFY(t *testing.T, topic string, devices map[string]nudgeInteropDevice) *nudgeInteropNTFY {
	t.Helper()
	n := &nudgeInteropNTFY{posts: make(chan nudgeInteropPost, 8), open: make(map[*nudgeInteropSubscription]struct{})}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		device := devices[token]
		if !ok || device.id == "" {
			t.Errorf("ntfy %s: missing or incorrect bearer authorization", r.Method)
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		switch r.Method {
		case http.MethodGet:
			name, jsonStream := strings.CutSuffix(strings.TrimPrefix(r.URL.Path, "/"), "/json")
			if _, err := hex.DecodeString(name); !jsonStream || len(name) != 32 || err != nil {
				t.Errorf("ntfy: invalid subscription path %q", r.URL.Path)
				w.WriteHeader(http.StatusNotFound)
				return
			}
			n.stream(w, r, &nudgeInteropSubscription{token, name, make(chan string, 8)})
		case http.MethodPost:
			body, err := io.ReadAll(io.LimitReader(r.Body, 16))
			title := r.Header.Get("X-Title")
			if err != nil || string(body) != "sync" || r.URL.Path != "/"+topic || title != device.id {
				t.Errorf("ntfy: unexpected POST path %q, X-Title %q or message %q", r.URL.Path, title, body)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			post := nudgeInteropPost{title, time.Now(), device.passes.Load()}
			recipients := make(map[string]bool)
			n.mu.Lock()
			for s := range n.open {
				if s.topic == topic {
					select {
					case s.events <- title:
						recipients[s.token] = true
					default:
						t.Error("ntfy: subscriber did not read its notifications")
					}
				}
			}
			n.mu.Unlock()
			if len(recipients) != len(devices) {
				t.Error("ntfy: shared topic did not deliver to both peers, including the sender")
			}
			select {
			case n.posts <- post:
			default:
				t.Error("ntfy: too many POST requests")
			}
			w.WriteHeader(http.StatusOK)
		default:
			t.Errorf("ntfy: unexpected method %s", r.Method)
			w.WriteHeader(http.StatusMethodNotAllowed)
		}
	}))
	t.Cleanup(server.Close)
	n.base = server.URL
	return n
}

func (n *nudgeInteropNTFY) stream(w http.ResponseWriter, r *http.Request, s *nudgeInteropSubscription) {
	w.Header().Set("Content-Type", "application/x-ndjson")
	encoder := json.NewEncoder(w)
	flusher := w.(http.Flusher)
	if err := encoder.Encode(map[string]string{"event": "open"}); err != nil {
		return
	}
	flusher.Flush()
	n.mu.Lock()
	n.open[s] = struct{}{}
	n.mu.Unlock()
	defer func() {
		n.mu.Lock()
		delete(n.open, s)
		n.mu.Unlock()
	}()
	// Rust notices a changed topic on the next line from ntfy. Keep the
	// streams open and send keepalives more often than the real server.
	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()
	for {
		var event map[string]string
		select {
		case <-r.Context().Done():
			return
		case title := <-s.events:
			event = map[string]string{"event": "message", "title": title, "message": "sync"}
		case <-ticker.C:
			event = map[string]string{"event": "keepalive"}
		}
		if err := encoder.Encode(event); err != nil {
			return
		}
		flusher.Flush()
	}
}
