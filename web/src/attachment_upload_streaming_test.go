package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"
)

// The paced upload below is deliberately small but spans both windows of the
// standalone server (10 s of whole-request read time and 15 s of write time).
// The Rust oracle has no such deadlines, so the comparison is the point: a
// body that keeps arriving must be accepted by both, not only by Rust. The
// windows are repeated here as literals so this test also builds against the
// base commit, where they are not yet named; its failure there is behavioural.
const (
	standaloneReadWindow  = 10 * time.Second
	standaloneWriteWindow = 15 * time.Second

	pacedPieceBytes = 8 << 10
	pacedPieces     = 40
	pacedPieceDelay = 450 * time.Millisecond
	pacedTotalBytes = pacedPieceBytes * pacedPieces
	pacedBodyByte   = byte('p')
)

type pacedBody struct {
	remaining int
}

func (b *pacedBody) Read(p []byte) (int, error) {
	if b.remaining <= 0 {
		return 0, io.EOF
	}
	time.Sleep(pacedPieceDelay)
	n := min(len(p), pacedPieceBytes, b.remaining)
	for i := 0; i < n; i++ {
		p[i] = pacedBodyByte
	}
	b.remaining -= n
	return n, nil
}

type pacedResult struct {
	status  int
	body    string
	elapsed time.Duration
	err     error
}

func pacedUpload(ctx context.Context, base string, cookie *http.Cookie, task, name string) pacedResult {
	start := time.Now()
	body := &pacedBody{remaining: pacedTotalBytes}
	req, err := http.NewRequestWithContext(ctx, "POST",
		base+"/api/upload?task="+url.QueryEscape(task)+"&name="+url.QueryEscape(name), body)
	if err != nil {
		return pacedResult{elapsed: time.Since(start), err: err}
	}
	req.ContentLength = pacedTotalBytes
	if cookie != nil {
		req.AddCookie(cookie)
	}
	req.Header.Set("X-Lists", "1")
	client := &http.Client{Transport: &http.Transport{}}
	defer client.CloseIdleConnections()
	res, err := client.Do(req)
	if err != nil {
		return pacedResult{elapsed: time.Since(start), err: err}
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(res.Body)
	elapsed := time.Since(start)
	if err != nil {
		return pacedResult{elapsed: elapsed, err: err}
	}
	return pacedResult{status: res.StatusCode, body: strings.TrimSpace(string(raw)), elapsed: elapsed}
}

// TestStandalonePacedUploadOutlivesRequestDeadlines boots the real Go server
// and the Rust oracle on copies of one synthetic store. Each receives the same
// valid body in small pieces over more than the Go server's write timeout. The
// Go server used to cut a healthy, progressing stream at its 10 s read window;
// both must finish and store the exact bytes, and the elapsed time proves the
// request really crossed both global windows.
func TestStandalonePacedUploadOutlivesRequestDeadlines(t *testing.T) {
	requireStandaloneOracles(t)
	base, task := pinnedLimitFixture(t)
	goWeb := buildStandaloneGoWeb(t)
	goDir := copyFixture(t, base)
	rustDir := copyFixture(t, base)
	goCtx, goBase, cookie := startStandaloneGo(t, goWeb, goDir, nil)
	rustCtx, rustBase := rustUploadServer(t, rustDir, nil)

	type outcome struct {
		side   string
		result pacedResult
	}
	done := make(chan outcome, 2)
	go func() {
		done <- outcome{"Go", pacedUpload(goCtx, goBase, cookie, task, "paced.pdf")}
	}()
	go func() {
		done <- outcome{"Rust", pacedUpload(rustCtx, rustBase, nil, task, "paced.pdf")}
	}()
	results := make(map[string]pacedResult, 2)
	for range 2 {
		got := <-done
		results[got.side] = got.result
	}

	var goJSON, rustJSON map[string]any
	for _, side := range []string{"Go", "Rust"} {
		got := results[side]
		if got.err != nil {
			t.Fatalf("%s paced upload: %v after %s", side, got.err, got.elapsed)
		}
		if got.status != http.StatusOK {
			t.Fatalf("%s paced upload: HTTP %d %s", side, got.status, got.body)
		}
		// The reply cannot arrive before the body, so this shows the exchange
		// ran past the server's whole-request read and write windows.
		if got.elapsed <= standaloneWriteWindow {
			t.Fatalf("%s paced upload finished in %s, inside the %s window; the test proves nothing",
				side, got.elapsed, standaloneWriteWindow)
		}
		var decoded map[string]any
		if err := json.Unmarshal([]byte(got.body), &decoded); err != nil {
			t.Fatalf("%s paced upload response: %v: %s", side, err, got.body)
		}
		if side == "Go" {
			goJSON = decoded
		} else {
			rustJSON = decoded
		}
	}
	for _, key := range []string{"name", "mime", "size", "present", "preview"} {
		if !reflect.DeepEqual(goJSON[key], rustJSON[key]) {
			t.Fatalf("paced upload %q differs: Go %#v, Rust %#v", key, goJSON[key], rustJSON[key])
		}
	}
	if want := float64(pacedTotalBytes); goJSON["size"] != want {
		t.Fatalf("paced upload size = %#v, want %d", goJSON["size"], pacedTotalBytes)
	}

	want := bytes.Repeat([]byte{pacedBodyByte}, pacedTotalBytes)
	for _, side := range []struct {
		name   string
		ctx    context.Context
		base   string
		cookie *http.Cookie
		id     string
	}{
		{"Go", goCtx, goBase, cookie, fmt.Sprint(goJSON["id"])},
		{"Rust", rustCtx, rustBase, nil, fmt.Sprint(rustJSON["id"])},
	} {
		if got := downloadAttachment(t, side.ctx, side.base, side.cookie, task, side.id); !bytes.Equal(got, want) {
			t.Fatalf("%s stored %d bytes, want the %d paced bytes", side.name, len(got), len(want))
		}
	}
}

// TestStandaloneStalledUploadStaysBounded is the control for the deadline
// re-arming: a sender that stops is released by the same read window, with
// nothing published or left in the temporary directory. The first case stops
// after one byte; the second stops only after several pieces arrived, so the
// window is proven to restart on real progress rather than only at request
// start. The Rust oracle has no read timeout and would hold such a sender
// open, so this bound is a deliberate, documented difference rather than
// parity.
func TestStandaloneStalledUploadStaysBounded(t *testing.T) {
	requireStandaloneOracles(t)
	cases := []struct {
		name   string
		prefix []byte
		pieces int
		pause  time.Duration
	}{
		{name: "one byte", prefix: []byte("x"), pieces: 1},
		{name: "after progress", prefix: bytes.Repeat([]byte("p"), 3*pacedPieceBytes), pieces: 3, pause: 300 * time.Millisecond},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			base, task := pinnedLimitFixture(t)
			goWeb := buildStandaloneGoWeb(t)
			goDir := copyFixture(t, base)
			temp := t.TempDir()
			_, goBase, cookie := startStandaloneGo(t, goWeb, goDir, map[string]string{"TMPDIR": temp})

			status, elapsed := stallingRequestPaced(t, goBase,
				"/api/upload?task="+url.QueryEscape(task)+"&name=file.bin", cookie,
				256<<10, tc.prefix, tc.pieces, tc.pause)
			if status != http.StatusBadRequest {
				t.Fatalf("stalled upload: HTTP %d, want 400", status)
			}
			if elapsed < standaloneReadWindow-2*time.Second || elapsed > standaloneReadWindow+6*time.Second {
				t.Fatalf("stalled upload was released after %s, want about %s", elapsed, standaloneReadWindow)
			}
			if files := blobFiles(t, goDir); len(files) != 0 {
				t.Fatalf("stalled upload left blobs: %v", files)
			}
			if left := uploadTempDirs(t, temp); len(left) != 0 {
				t.Fatalf("stalled upload left temp dirs: %v", left)
			}
		})
	}
}

// TestStandaloneNonUploadKeepsReadDeadline shows the fix is scoped to
// /api/upload: another POST path that stalls mid-body is still cut by the
// server's global read window rather than waiting for the client.
func TestStandaloneNonUploadKeepsReadDeadline(t *testing.T) {
	requireStandaloneOracles(t)
	base, _ := pinnedLimitFixture(t)
	goWeb := buildStandaloneGoWeb(t)
	goDir := copyFixture(t, base)
	_, goBase, cookie := startStandaloneGo(t, goWeb, goDir, nil)

	status, elapsed := stallingRequest(t, goBase, "/api/call", cookie, 100, []byte(`{"op":"over`))
	if status != http.StatusBadRequest {
		t.Fatalf("stalled non-upload: HTTP %d, want 400", status)
	}
	if elapsed < standaloneReadWindow-2*time.Second || elapsed > standaloneReadWindow+6*time.Second {
		t.Fatalf("stalled non-upload was released after %s, want about %s", elapsed, standaloneReadWindow)
	}
}

// TestStandaloneUploadKeepsConnectionReusable sends a valid upload and then a
// second request on the very same connection. Re-arming both deadlines must
// leave the HTTP/1.1 connection usable instead of poisoning its deadlines.
func TestStandaloneUploadKeepsConnectionReusable(t *testing.T) {
	base, task := pinnedLimitFixture(t)
	goWeb := buildStandaloneGoWeb(t)
	goDir := copyFixture(t, base)
	_, goBase, cookie := startStandaloneGo(t, goWeb, goDir, nil)
	host := strings.TrimPrefix(goBase, "http://")
	conn, err := net.DialTimeout("tcp", host, 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if err := conn.SetDeadline(time.Now().Add(15 * time.Second)); err != nil {
		t.Fatal(err)
	}
	reader := bufio.NewReader(conn)

	data := []byte("%PDF-1.4\nsame connection\n")
	reply := rawRoundTrip(t, conn, reader, "POST",
		"/api/upload?task="+url.QueryEscape(task)+"&name=reuse.pdf", host, cookie, data)
	if reply.status != http.StatusOK {
		t.Fatalf("upload on a fresh connection: HTTP %d %s", reply.status, reply.body)
	}
	if reply.close {
		t.Fatal("upload reply closed the connection instead of keeping it reusable")
	}
	var added map[string]any
	if err := json.Unmarshal(reply.body, &added); err != nil {
		t.Fatalf("upload reply: %v: %s", err, reply.body)
	}
	id, _ := added["id"].(string)
	if id == "" {
		t.Fatalf("upload reply has no attachment id: %s", reply.body)
	}

	reply = rawRoundTrip(t, conn, reader, "GET", "/api/task?id="+url.QueryEscape(task), host, cookie, nil)
	if reply.status != http.StatusOK {
		t.Fatalf("follow-up request on the upload connection: HTTP %d %s", reply.status, reply.body)
	}
	if !bytes.Contains(reply.body, []byte(id)) {
		t.Fatalf("follow-up request did not return the uploaded attachment %s: %s", id, reply.body)
	}
}

// stallingRequest writes a declared-length request, sends only prefix, and
// waits for the server's reply without closing its send side.
func stallingRequest(t *testing.T, base, path string, cookie *http.Cookie, declared int, prefix []byte) (int, time.Duration) {
	t.Helper()
	return stallingRequestPaced(t, base, path, cookie, declared, prefix, 1, 0)
}

// stallingRequestPaced sends prefix in pieces chunks, pausing between them,
// then stops. It returns the status and the time from the last byte sent to
// the reply, so a bound that restarts after real progress can be checked.
func stallingRequestPaced(t *testing.T, base, path string, cookie *http.Cookie, declared int, prefix []byte, pieces int, pause time.Duration) (int, time.Duration) {
	t.Helper()
	if pieces < 1 {
		pieces = 1
	}
	host := strings.TrimPrefix(base, "http://")
	conn, err := net.DialTimeout("tcp", host, 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if err := conn.SetWriteDeadline(time.Now().Add(5 * time.Second)); err != nil {
		t.Fatal(err)
	}
	request := fmt.Sprintf("POST %s HTTP/1.1\r\nHost: %s\r\nX-Lists: 1\r\nCookie: %s=%s\r\nContent-Length: %d\r\n\r\n",
		path, host, sessionCookie, cookie.Value, declared)
	if _, err := io.WriteString(conn, request); err != nil {
		t.Fatal(err)
	}
	chunk := max(1, (len(prefix)+pieces-1)/pieces)
	for i := 0; i < pieces; i++ {
		if i > 0 && pause > 0 {
			time.Sleep(pause)
		}
		start := min(i*chunk, len(prefix))
		end := min((i+1)*chunk, len(prefix))
		if _, err := conn.Write(prefix[start:end]); err != nil {
			t.Fatal(err)
		}
	}
	start := time.Now()
	if err := conn.SetReadDeadline(time.Now().Add(standaloneWriteWindow + 5*time.Second)); err != nil {
		t.Fatal(err)
	}
	req, err := http.NewRequest("POST", base+path, nil)
	if err != nil {
		t.Fatal(err)
	}
	res, err := http.ReadResponse(bufio.NewReader(conn), req)
	if err != nil {
		t.Fatalf("read reply after %s: %v", time.Since(start), err)
	}
	defer res.Body.Close()
	_, _ = io.Copy(io.Discard, res.Body)
	return res.StatusCode, time.Since(start)
}

type rawReply struct {
	status int
	body   []byte
	close  bool
}

func rawRoundTrip(t *testing.T, conn net.Conn, reader *bufio.Reader, method, target, host string, cookie *http.Cookie, body []byte) rawReply {
	t.Helper()
	var request strings.Builder
	fmt.Fprintf(&request, "%s %s HTTP/1.1\r\nHost: %s\r\n", method, target, host)
	if cookie != nil {
		fmt.Fprintf(&request, "Cookie: %s=%s\r\n", cookie.Name, cookie.Value)
	}
	if method == http.MethodPost {
		request.WriteString("X-Lists: 1\r\n")
	}
	if body != nil {
		fmt.Fprintf(&request, "Content-Length: %d\r\n", len(body))
	}
	request.WriteString("\r\n")
	if _, err := conn.Write(append([]byte(request.String()), body...)); err != nil {
		t.Fatalf("%s %s: %v", method, target, err)
	}
	req, err := http.NewRequest(method, "http://"+host+target, nil)
	if err != nil {
		t.Fatal(err)
	}
	res, err := http.ReadResponse(reader, req)
	if err != nil {
		t.Fatalf("read %s %s reply: %v", method, target, err)
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatalf("read %s %s body: %v", method, target, err)
	}
	return rawReply{status: res.StatusCode, body: raw, close: res.Close}
}

func downloadAttachment(t *testing.T, ctx context.Context, base string, cookie *http.Cookie, task, id string) []byte {
	t.Helper()
	req, err := http.NewRequestWithContext(ctx, "GET",
		base+"/api/file?task="+url.QueryEscape(task)+"&id="+url.QueryEscape(id), nil)
	if err != nil {
		t.Fatal(err)
	}
	if cookie != nil {
		req.AddCookie(cookie)
	}
	client := &http.Client{Transport: &http.Transport{}}
	defer client.CloseIdleConnections()
	res, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatal(err)
	}
	if res.StatusCode != http.StatusOK {
		t.Fatalf("download attachment: HTTP %d %s", res.StatusCode, raw)
	}
	return raw
}

func requireStandaloneOracles(t *testing.T) {
	t.Helper()
	if os.Getenv("LISTS_RUST_READER") == "" || os.Getenv("LISTS_RUST_WEB") == "" {
		t.Skip("set LISTS_RUST_READER and LISTS_RUST_WEB to the baseline Rust binaries")
	}
}
