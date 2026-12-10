// Package ntfy sends and receives content-free sync nudges.
package ntfy

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"
)

const (
	subscriptionIdle = 120 * time.Second // ntfy sends keepalives every 45 seconds.
	sendTimeout      = 5 * time.Second
	sendConcurrency  = 8
)

type origin struct {
	scheme, host, port string
}

type Client struct {
	server, token string
	own           origin
	http          http.Client
	idleTimeout   time.Duration
}

// New accepts an empty server for sending nudges without credentials.
func New(server, token string) (*Client, error) {
	client := &Client{
		token: strings.TrimSpace(token),
		http: http.Client{
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
		idleTimeout: subscriptionIdle,
	}
	server = strings.TrimSpace(server)
	if server == "" {
		return client, nil
	}
	target, own := parseURL(server)
	if target == nil || target.ForceQuery || target.RawQuery != "" {
		return nil, errors.New("expected an ntfy HTTP(S) server URL without credentials, query or fragment")
	}
	client.server = strings.TrimRight(target.String(), "/")
	client.own = own
	return client, nil
}

func (c *Client) Server() string { return c.server }

func parseURL(address string) (*url.URL, origin) {
	target, err := url.Parse(address)
	if err != nil || target.User != nil || strings.Contains(address, "#") ||
		(target.Scheme != "http" && target.Scheme != "https") {
		return nil, origin{}
	}
	host := target.Hostname()
	if host == "" {
		return nil, origin{}
	}
	if strings.HasPrefix(target.Host, "[") {
		ip, err := netip.ParseAddr(host)
		if err != nil || !ip.Is6() {
			return nil, origin{}
		}
		host = ip.String()
	} else if strings.Contains(host, ":") || !utf8.ValidString(host) {
		return nil, origin{}
	} else {
		// Unicode case conversion can equate distinct IDNA names, such as İ and i.
		host = strings.Map(func(r rune) rune {
			if 'A' <= r && r <= 'Z' {
				return r + ('a' - 'A')
			}
			return r
		}, host)
	}
	port := "80"
	if target.Scheme == "https" {
		port = "443"
	}
	if explicit := target.Port(); explicit != "" {
		number, err := strconv.ParseUint(explicit, 10, 16)
		if err != nil {
			return nil, origin{}
		}
		port = strconv.FormatUint(number, 10)
	}
	return target, origin{target.Scheme, host, port}
}

func (c *Client) authorize(request *http.Request, atHome bool) {
	if atHome && c.token != "" {
		request.Header.Set("Authorization", "Bearer "+c.token)
	}
}

// Subscribe wakes for each peer message and reports whether a stream was established.
// The caller handles reconnection and decides how to catch up after a break.
func (c *Client) Subscribe(ctx context.Context, endpoint, device string, state func(refused bool), wake func()) (connected bool) {
	target, peer := parseURL(endpoint)
	if target == nil {
		return false
	}
	target.RawPath = strings.TrimRight(target.EscapedPath(), "/") + "/json"
	target.Path, _ = url.PathUnescape(target.RawPath)
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, target.String(), nil)
	if err != nil {
		return false
	}
	c.authorize(request, peer == c.own)

	deadline := time.AfterFunc(c.idleTimeout, cancel)
	response, err := c.http.Do(request)
	deadline.Stop()
	if err != nil {
		return false
	}
	defer response.Body.Close()
	if denied(response.StatusCode) {
		state(true)
	}
	if !success(response.StatusCode) {
		return false
	}
	state(false)

	scanner := bufio.NewScanner(idleReader{response.Body, c.idleTimeout, cancel})
	for scanner.Scan() && ctx.Err() == nil {
		var event struct {
			Event string  `json:"event"`
			Title *string `json:"title"`
		}
		if json.Unmarshal(scanner.Bytes(), &event) == nil && event.Event == "message" &&
			(event.Title == nil || *event.Title != device) {
			wake()
		}
	}
	return true
}

type idleReader struct {
	body    io.Reader
	timeout time.Duration
	cancel  context.CancelFunc
}

func (r idleReader) Read(buffer []byte) (int, error) {
	timer := time.AfterFunc(r.timeout, r.cancel)
	defer timer.Stop()
	return r.body.Read(buffer)
}

// Send waits for one batch of nudges. Only replies from the configured server
// affect its refusal status, and a refusal takes precedence over a success.
func (c *Client) Send(ctx context.Context, device string, endpoints []string, state func(refused bool)) {
	type delivery struct {
		address string
		atHome  bool
	}
	targets := make(map[string]bool)
	for _, endpoint := range endpoints {
		if target, peer := parseURL(endpoint); target != nil {
			targets[target.String()] = peer == c.own
		}
	}
	jobs := make(chan delivery, len(targets))
	for address, atHome := range targets {
		jobs <- delivery{address, atHome}
	}
	close(jobs)

	var passed, refused atomic.Bool
	var workers sync.WaitGroup
	for range min(len(targets), sendConcurrency) {
		workers.Go(func() {
			for target := range jobs {
				if ctx.Err() != nil {
					return
				}
				code := c.post(ctx, device, target.address, target.atHome)
				if target.atHome && success(code) {
					passed.Store(true)
				}
				if target.atHome && denied(code) {
					refused.Store(true)
				}
			}
		})
	}
	workers.Wait()
	if passed.Load() || refused.Load() {
		state(refused.Load())
	}
}

func (c *Client) post(ctx context.Context, device, endpoint string, atHome bool) int {
	ctx, cancel := context.WithTimeout(ctx, sendTimeout)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, strings.NewReader("sync"))
	if err != nil {
		return 0
	}
	request.Header.Set("Content-Type", "text/plain; charset=utf-8")
	request.Header.Set("X-Title", device)
	c.authorize(request, atHome)
	response, err := c.http.Do(request)
	if err != nil {
		return 0
	}
	response.Body.Close()
	return response.StatusCode
}

func success(code int) bool { return code >= 200 && code < 300 }

func denied(code int) bool { return code == http.StatusUnauthorized || code == http.StatusForbidden }
