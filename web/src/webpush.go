package main

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"slices"
	"strings"
	"time"

	webpush "github.com/SherClockHolmes/webpush-go"
)

var webPushClient = &http.Client{
	Transport:     &http.Transport{DialContext: dialPushEndpoint, IdleConnTimeout: 90 * time.Second},
	Timeout:       4 * time.Second,
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

var sharedIPv4 = netip.PrefixFrom(netip.AddrFrom4([4]byte{100, 64, 0, 0}), 10)

func dialPushEndpoint(ctx context.Context, network, address string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(address)
	if err != nil {
		return nil, err
	}
	addrs, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
	if err != nil {
		return nil, err
	}
	// Dial only validated IPs, not the name a second time.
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

func (p *pushRegistry) deliver(ctx context.Context, b pushBrowser, key string, payload []byte) (int, error) {
	if err := b.validate(); err != nil {
		return 0, err
	}
	topic := sha256.Sum256([]byte(key))
	res, err := webpush.SendNotificationWithContext(ctx, payload, &webpush.Subscription{
		Endpoint: b.Endpoint,
		Keys:     webpush.Keys{P256dh: b.P256DH, Auth: b.Auth},
	}, &webpush.Options{
		HTTPClient: p.client, TTL: 3600, Urgency: webpush.UrgencyHigh,
		Topic: base64.RawURLEncoding.EncodeToString(topic[:])[:32], Subscriber: strings.TrimPrefix(p.subject, "mailto:"),
		VAPIDPublicKey: base64.RawURLEncoding.EncodeToString(p.key.PublicKey().Bytes()), VAPIDPrivateKey: base64.RawURLEncoding.EncodeToString(p.key.Bytes()),
	})
	if err != nil {
		return 0, err
	}
	defer res.Body.Close()
	return res.StatusCode, nil
}

func (p *pushRegistry) testDelivery(w http.ResponseWriter, r *http.Request, endpoint string) {
	p.mu.Lock()
	i := slices.IndexFunc(p.browsers, func(b pushBrowser) bool { return b.Endpoint == endpoint })
	if i < 0 {
		p.mu.Unlock()
		authError(w, http.StatusNotFound, "this browser is not subscribed")
		return
	}
	b := p.browsers[i]
	p.mu.Unlock()
	status, err := p.deliver(r.Context(), b, "test", []byte(`{"key":"test","kind":"test"}`))
	switch {
	case err == nil && status >= 200 && status < 300:
		jsonReply(w, http.StatusOK, map[string]bool{"ok": true})
	case status == http.StatusNotFound || status == http.StatusGone:
		if err := p.dropGone(b); err != nil {
			authError(w, http.StatusInternalServerError, "could not save push subscriptions")
		} else {
			authError(w, http.StatusGone, "the browser no longer has this subscription")
		}
	default:
		authError(w, http.StatusBadGateway, "the push service refused the notification or could not be reached")
	}
}

func (p *pushRegistry) dropGone(b pushBrowser) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	// A failed delivery must not remove a replacement with new keys.
	rows := slices.DeleteFunc(slices.Clone(p.browsers), func(row pushBrowser) bool {
		return row.Endpoint == b.Endpoint && row.P256DH == b.P256DH && row.Auth == b.Auth
	})
	if len(rows) == len(p.browsers) {
		return nil
	}
	return p.save(rows)
}
