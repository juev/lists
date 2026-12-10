package main

import (
	"context"
	"crypto/rand"
	"errors"
	"html"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/coreos/go-oidc/v3/oidc"
	"golang.org/x/oauth2"
)

const (
	oidcBrowserCookie = "lists_oidc_browser"
	oidcPendingTTL    = 10 * time.Minute
	oidcMaxPending    = 1000
)

type oidcAttempt struct {
	browser  string
	nonce    string
	verifier string
	created  time.Time
}

type oidcLogin struct {
	issuer  *url.URL
	allow   []string
	pending map[string]oidcAttempt
	mu      sync.Mutex

	discovery sync.Mutex
	config    oauth2.Config
	verifier  *oidc.IDTokenVerifier
}

type oidcTransport struct{}

func (oidcTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	res, err := http.DefaultTransport.RoundTrip(r)
	if err == nil {
		res.Body = http.MaxBytesReader(nil, res.Body, 1<<20)
	}
	return res, err
}

var oidcClient = &http.Client{
	Transport: oidcTransport{},
	Timeout:   4 * time.Second,
	CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	},
}

func oidcURL(raw string) *url.URL {
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" || u.User != nil || u.Fragment != "" {
		return nil
	}
	if u.Scheme != "https" && u.Scheme != "http" {
		return nil
	}
	return u
}

func newOIDCLogin(issuer, publicURL, clientID, clientSecret, allowed string) (*oidcLogin, error) {
	authority, public := oidcURL(issuer), oidcURL(publicURL)
	if authority == nil || authority.RawQuery != "" || authority.ForceQuery ||
		public == nil || public.RawQuery != "" || public.ForceQuery || clientID == "" {
		return nil, errors.New("OIDC needs an issuer, client id and public address")
	}
	if host := authority.Hostname(); authority.Scheme != "https" && host != "localhost" && !net.ParseIP(host).IsLoopback() {
		return nil, errors.New("the OIDC issuer must use HTTPS outside loopback")
	}
	var allow []string
	for _, entry := range strings.Split(allowed, ",") {
		if entry = strings.TrimSpace(entry); entry != "" {
			allow = append(allow, entry)
		}
	}
	if len(allow) == 0 {
		return nil, errors.New("OIDC needs LISTS_OIDC_ALLOW")
	}
	return &oidcLogin{
		issuer: authority, allow: allow, pending: make(map[string]oidcAttempt),
		config: oauth2.Config{
			ClientID: clientID, ClientSecret: clientSecret,
			RedirectURL: strings.TrimRight(public.String(), "/") + "/auth/callback",
			Scopes:      []string{oidc.ScopeOpenID, "email"},
		},
	}, nil
}

func (o *oidcLogin) discover(ctx context.Context) (oauth2.Config, *oidc.IDTokenVerifier, error) {
	o.discovery.Lock()
	defer o.discovery.Unlock()
	if err := ctx.Err(); err != nil {
		return oauth2.Config{}, nil, err
	}
	if o.verifier == nil {
		provider, err := oidc.NewProvider(oidc.ClientContext(ctx, oidcClient), o.issuer.String())
		if err != nil {
			return oauth2.Config{}, nil, err
		}
		endpoint := provider.Endpoint()
		var metadata struct {
			Keys string `json:"jwks_uri"`
		}
		if err := provider.Claims(&metadata); err != nil {
			return oauth2.Config{}, nil, err
		}
		for _, raw := range []string{endpoint.AuthURL, endpoint.TokenURL, metadata.Keys} {
			u := oidcURL(raw)
			if u == nil || (u.Scheme != "https" && (o.issuer.Scheme != "http" || u.Host != o.issuer.Host)) {
				return oauth2.Config{}, nil, errors.New("the OIDC provider announced an insecure endpoint")
			}
		}
		// The existing Lists server sends client credentials in the form body.
		endpoint.AuthStyle = oauth2.AuthStyleInParams
		o.config.Endpoint = endpoint
		o.verifier = provider.Verifier(&oidc.Config{ClientID: o.config.ClientID})
	}
	return o.config, o.verifier, nil
}

func (o *oidcLogin) begin(ctx context.Context, browser string) (string, error) {
	conf, _, err := o.discover(ctx)
	if err != nil {
		return "", err
	}
	state := rand.Text()
	attempt := oidcAttempt{browser: browser, nonce: rand.Text(), verifier: oauth2.GenerateVerifier(), created: time.Now()}
	o.mu.Lock()
	var oldest string
	for key, pending := range o.pending {
		if attempt.created.Sub(pending.created) >= oidcPendingTTL {
			delete(o.pending, key)
		} else if oldest == "" || pending.created.Before(o.pending[oldest].created) {
			oldest = key
		}
	}
	if len(o.pending) >= oidcMaxPending {
		delete(o.pending, oldest)
	}
	o.pending[state] = attempt
	o.mu.Unlock()
	return conf.AuthCodeURL(state, oidc.Nonce(attempt.nonce), oauth2.S256ChallengeOption(attempt.verifier)), nil
}

func (o *oidcLogin) finish(ctx context.Context, browser, state, code string) bool {
	o.mu.Lock()
	attempt, ok := o.pending[state]
	matches := ok && attempt.browser == browser
	if matches {
		delete(o.pending, state)
	}
	o.mu.Unlock()
	if !matches || time.Since(attempt.created) >= oidcPendingTTL || code == "" {
		return false
	}
	conf, verify, err := o.discover(ctx)
	if err != nil {
		return false
	}
	ctx = oidc.ClientContext(ctx, oidcClient)
	token, err := conf.Exchange(ctx, code, oauth2.VerifierOption(attempt.verifier))
	if err != nil {
		return false
	}
	raw, _ := token.Extra("id_token").(string)
	verified, err := verify.Verify(ctx, raw)
	if err != nil || verified.Nonce != attempt.nonce || verified.Subject == "" {
		return false
	}
	var claims struct {
		Email    string `json:"email"`
		Verified bool   `json:"email_verified"`
		Party    string `json:"azp"`
	}
	if verified.Claims(&claims) != nil || ((len(verified.Audience) > 1 || claims.Party != "") && claims.Party != conf.ClientID) {
		return false
	}
	for _, allowed := range o.allow {
		if allowed == verified.Subject || (claims.Verified && strings.EqualFold(allowed, claims.Email)) {
			return true
		}
	}
	return false
}

func (o *oidcLogin) registerRoutes(routes *http.ServeMux, secure bool, openSession func() *http.Cookie) {
	cookieName := oidcBrowserCookie
	if secure {
		cookieName = "__Host-" + cookieName
	}
	routes.HandleFunc("GET /auth/login", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		browser := rand.Text()
		if cookie, err := r.Cookie(cookieName); err == nil && len(cookie.Value) == len(browser) {
			browser = cookie.Value
		}
		ctx, cancel := context.WithTimeout(r.Context(), oidcClient.Timeout)
		defer cancel()
		location, err := o.begin(ctx, browser)
		if err != nil {
			oidcPage(w, 502, "Could not discover the OpenID Connect provider.")
			return
		}
		http.SetCookie(w, &http.Cookie{Name: cookieName, Value: browser, Path: "/", Secure: secure,
			HttpOnly: true, SameSite: http.SameSiteLaxMode, MaxAge: int(oidcPendingTTL / time.Second)})
		http.Redirect(w, r, location, http.StatusFound)
	})
	routes.HandleFunc("GET /auth/callback", func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), oidcClient.Timeout)
		defer cancel()
		q := r.URL.Query()
		cookie, err := r.Cookie(cookieName)
		if err != nil || !o.finish(ctx, cookie.Value, q.Get("state"), q.Get("code")) {
			oidcPage(w, 403, "OpenID Connect sign-in was refused.")
			return
		}
		http.SetCookie(w, openSession())
		oidcPage(w, 200, "")
	})
}

func oidcPage(w http.ResponseWriter, status int, message string) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline'; frame-ancestors 'none'")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.WriteHeader(status)
	_, _ = io.WriteString(w, "<!doctype html><meta charset=utf-8><title>Lists</title>")
	if status == http.StatusOK {
		// A top-level page lets the next request carry a SameSite=Strict cookie.
		_, _ = io.WriteString(w, "<script>location.replace('/')</script>")
	} else {
		_, _ = io.WriteString(w, "<h1>Lists</h1><p>"+html.EscapeString(message)+`</p><p><a href="/">Back</a></p>`)
	}
}
