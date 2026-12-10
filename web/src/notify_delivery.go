package main

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"os"
	"slices"
	"strings"
	"time"

	webpush "github.com/SherClockHolmes/webpush-go"
)

var webPushClient = &http.Client{
	Transport: &http.Transport{DialContext: dialPushEndpoint, IdleConnTimeout: 90 * time.Second},
	Timeout:   4 * time.Second,
	CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	},
}

var sharedIPv4 = netip.MustParsePrefix("100.64.0.0/10")

func dialPushEndpoint(ctx context.Context, network, address string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(address)
	if err != nil {
		return nil, err
	}
	addrs, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
	if err != nil {
		return nil, err
	}
	// Dial the validated address, so DNS cannot resolve differently at connect time.
	var dialer net.Dialer
	for _, ip := range addrs {
		ip = ip.Unmap()
		if ip.IsGlobalUnicast() && !ip.IsPrivate() && !sharedIPv4.Contains(ip) {
			conn, err := dialer.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
			if err == nil {
				return conn, nil
			}
		}
	}
	return nil, errors.New("no usable public push address")
}

func pushSubject() string {
	subject := os.Getenv("LISTS_VAPID_SUBJECT")
	if subject == "" {
		subject = os.Getenv("LISTS_WEB_URL")
	}
	if strings.HasPrefix(subject, "https://") || strings.HasPrefix(subject, "mailto:") {
		return subject
	}
	return "https://github.com/juev/lists"
}

func (p *pushRegistry) deliver(ctx context.Context, browser pushBrowser, key string, payload []byte) (int, error) {
	topic := sha256.Sum256([]byte(key))
	res, err := webpush.SendNotificationWithContext(ctx, payload, &webpush.Subscription{
		Endpoint: browser.Endpoint, Keys: webpush.Keys{P256dh: browser.P256DH, Auth: browser.Auth},
	}, &webpush.Options{
		HTTPClient: p.client, TTL: 3600, Urgency: webpush.UrgencyHigh,
		Topic: base64.RawURLEncoding.EncodeToString(topic[:])[:32], Subscriber: strings.TrimPrefix(p.subject, "mailto:"),
		VAPIDPublicKey: p.publicKey(), VAPIDPrivateKey: base64.RawURLEncoding.EncodeToString(p.key.Bytes()),
	})
	if err != nil {
		return 0, err
	}
	defer res.Body.Close()
	return res.StatusCode, nil
}

func (p *pushRegistry) testDelivery(w http.ResponseWriter, r *http.Request, endpoint string) {
	p.mu.Lock()
	i := slices.IndexFunc(p.browsers, func(browser pushBrowser) bool { return browser.Endpoint == endpoint })
	if i < 0 {
		p.mu.Unlock()
		apiError(w, 404, "this browser is not subscribed")
		return
	}
	browser := p.browsers[i]
	p.mu.Unlock()
	status, err := p.deliver(r.Context(), browser, "test", []byte(`{"key":"test","kind":"test"}`))
	switch {
	case err == nil && status >= 200 && status < 300:
		apiJSON(w, 200, map[string]bool{"ok": true})
	case status == http.StatusNotFound || status == http.StatusGone:
		if err := p.dropGone(browser); err != nil {
			apiError(w, 500, "could not save push subscriptions")
		} else {
			apiError(w, 410, "the browser no longer has this subscription")
		}
	default:
		apiError(w, 502, "the push service refused the notification or could not be reached")
	}
}

func (p *pushRegistry) dropGone(browser pushBrowser) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	// A failed delivery must not remove a replacement with new keys.
	rows := slices.DeleteFunc(slices.Clone(p.browsers), func(row pushBrowser) bool {
		return row.Endpoint == browser.Endpoint && row.P256DH == browser.P256DH && row.Auth == browser.Auth
	})
	if len(rows) == len(p.browsers) {
		return nil
	}
	return p.saveLocked(rows)
}
