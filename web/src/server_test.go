package main

import (
	"context"
	"crypto/rand"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestContainerListenerRequiresAuthentication(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "volume")
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	rejected, err := net.Listen("tcp4", "0.0.0.0:0")
	if err != nil {
		t.Fatal(err)
	}
	if err := serveWeb(ctx, rejected, dir, webAuthConfig{}, webSyncConfig{}); err == nil {
		t.Fatal("the wildcard listener accepted an unauthenticated configuration")
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("refused startup touched the data directory: %v", err)
	}

	listener, err := net.Listen("tcp4", "0.0.0.0:0")
	if err != nil {
		t.Fatal(err)
	}
	password := rand.Text()
	done := make(chan error, 1)
	go func() { done <- serveWeb(ctx, listener, dir, webAuthConfig{password: password}, webSyncConfig{}) }()
	t.Cleanup(func() {
		cancel()
		if err := <-done; err != nil {
			t.Errorf("serve authenticated container listener: %v", err)
		}
	})
	base := "http://127.0.0.1:" + strconv.Itoa(listener.Addr().(*net.TCPAddr).Port)
	request := func(method, path, body string, session *http.Cookie, want int) []*http.Cookie {
		t.Helper()
		req, err := http.NewRequestWithContext(ctx, method, base+path, strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		if session != nil {
			req.AddCookie(session)
		}
		client := handoffLoopbackClient(5 * time.Second)
		defer client.CloseIdleConnections()
		res, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		if _, err := io.Copy(io.Discard, res.Body); err != nil {
			t.Fatal(err)
		}
		if res.StatusCode != want {
			t.Fatalf("%s %s: HTTP %d, want %d", method, path, res.StatusCode, want)
		}
		return res.Cookies()
	}
	const tasks = "/api/tasks?scope=inbox"
	request(http.MethodGet, tasks, "", nil, 401)
	cookies := request(http.MethodPost, "/api/login", `{"password":"`+password+`"}`, nil, 200)
	if len(cookies) != 1 {
		t.Fatal("the password did not establish a session")
	}
	request(http.MethodGet, tasks, "", cookies[0], 200)
}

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
	go func() { done <- serveWeb(ctx, listener, dir, webAuthConfig{password: "fixture-only"}, webSyncConfig{}) }()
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

// R134/R152: passwords and tokens share the same per-client failure count.
// Run both executables so the environment flag is tested through main.
func TestStandaloneTrustedProxyMatchesRust(t *testing.T) {
	rust := os.Getenv("LISTS_RUST_WEB")
	if rust == "" {
		t.Skip("set LISTS_RUST_WEB to the baseline lists-web executable")
	}
	db, _, fixture, _ := taskStore(t)
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	goWeb := buildStandaloneGoWeb(t)
	for _, server := range []struct{ name, binary string }{{"rust", rust}, {"go", goWeb}} {
		t.Run(server.name, func(t *testing.T) {
			for _, trust := range []string{"0", "1"} {
				t.Run("trust="+trust, func(t *testing.T) {
					process := startWebProcess(t, server.binary, copyFixture(t, fixture), map[string]string{"LISTS_TRUST_PROXY": trust})
					client := handoffLoopbackClient(5 * time.Second)
					defer client.CloseIdleConnections()
					request := func(method, path, body, bearer, forwarded string, status int) {
						t.Helper()
						req, err := http.NewRequestWithContext(t.Context(), method, process.base+path, strings.NewReader(body))
						if err != nil {
							t.Fatal(err)
						}
						if forwarded != "" {
							req.Header.Set("X-Forwarded-For", forwarded)
						}
						if bearer != "" {
							req.Header.Set("Authorization", "Bearer "+bearer)
						}
						res, err := client.Do(req)
						if err != nil {
							t.Fatal(err)
						}
						defer res.Body.Close()
						if _, err := io.Copy(io.Discard, res.Body); err != nil {
							t.Fatal(err)
						}
						if res.StatusCode != status || (status == 429 && res.Header.Get("Retry-After") == "") {
							t.Fatalf("%s %s via %q: HTTP %d, want %d (with Retry-After for 429)", method, path, forwarded, res.StatusCode, status)
						}
					}
					const password = `{"password":"fixture-only"}`
					const limited = "203.0.113.1, 2001:db8::1"
					for range 4 {
						request("POST", "/api/login", `{"password":"wrong"}`, "", limited, 401)
					}
					request("GET", "/api/overview", "", "fixture-unknown", "203.0.113.2, 2001:db8::1", 401)
					request("POST", "/api/login", password, "", limited, 429)
					request("GET", "/api/overview", "", "fixture-unknown", limited, 429)

					other := 429
					if trust == "1" {
						other = 200
					}
					request("POST", "/api/login", password, "", "203.0.113.1, 2001:db8::2", other)
					request("POST", "/api/login", password, "", "", other)
					request("POST", "/api/login", password, "", limited+", ", other)
				})
			}
		})
	}
}
