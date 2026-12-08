package main

import (
	"context"
	"crypto/rand"
	"errors"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/coreos/go-oidc/v3/oidc"
	"golang.org/x/oauth2"
)

const oidcStateCookie = "lists_oidc_state"
const oidcPendingTTL = 10 * time.Minute
const oidcMaxPending = 1000

type oidcAttempt struct {
	nonce, verifier string
	created         time.Time
}

type previewOIDC struct {
	issuer   string
	allow    []string
	mu       sync.Mutex
	pending  map[string]oidcAttempt
	config   oauth2.Config
	verifier *oidc.IDTokenVerifier
}

type oidcTransport struct{}

func (oidcTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	res, err := http.DefaultTransport.RoundTrip(r)
	if err == nil {
		res.Body = http.MaxBytesReader(nil, res.Body, 1<<20)
	}
	return res, err
}

var oidcClient = &http.Client{Transport: oidcTransport{}, Timeout: 4 * time.Second,
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

func oidcURL(raw string) *url.URL {
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" || u.User != nil || u.Fragment != "" {
		return nil
	}
	host := u.Hostname()
	if u.Scheme == "https" || (u.Scheme == "http" && (host == "localhost" || net.ParseIP(host).IsLoopback())) {
		return u
	}
	return nil
}

func newPreviewOIDC(issuer, publicURL, clientID, clientSecret, allowed string) (*previewOIDC, error) {
	issuerURL, public := oidcURL(issuer), oidcURL(publicURL)
	if issuerURL == nil || issuerURL.RawQuery != "" || public == nil || public.RawQuery != "" || clientID == "" {
		return nil, errors.New("OIDC needs an HTTPS issuer, client id and public address (HTTP is loopback only)")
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
	return &previewOIDC{issuer: issuer, allow: allow, pending: map[string]oidcAttempt{}, config: oauth2.Config{
		ClientID: clientID, ClientSecret: clientSecret, RedirectURL: strings.TrimRight(public.String(), "/") + "/auth/callback", Scopes: []string{oidc.ScopeOpenID, "email"},
	}}, nil
}

func (o *previewOIDC) discover(ctx context.Context) (oauth2.Config, *oidc.IDTokenVerifier, error) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.verifier == nil {
		provider, err := oidc.NewProvider(oidc.ClientContext(ctx, oidcClient), o.issuer)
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
		issuer, _ := url.Parse(o.issuer)
		for _, raw := range []string{endpoint.AuthURL, endpoint.TokenURL, metadata.Keys} {
			u := oidcURL(raw)
			if u == nil || (u.Scheme != "https" && (issuer.Scheme != "http" || u.Host != issuer.Host)) {
				return oauth2.Config{}, nil, errors.New("unsafe OIDC provider endpoint")
			}
		}
		// The existing Lists configuration uses client_secret_post, including public clients without a secret.
		endpoint.AuthStyle = oauth2.AuthStyleInParams
		o.config.Endpoint = endpoint
		o.verifier = provider.Verifier(&oidc.Config{ClientID: o.config.ClientID})
	}
	return o.config, o.verifier, nil
}

func (o *previewOIDC) begin(ctx context.Context) (state, location string, err error) {
	conf, _, err := o.discover(ctx)
	if err != nil {
		return "", "", err
	}
	state = rand.Text()
	a := oidcAttempt{nonce: rand.Text(), verifier: oauth2.GenerateVerifier(), created: time.Now()}
	o.mu.Lock()
	var oldest string
	for key, pending := range o.pending {
		if a.created.Sub(pending.created) >= oidcPendingTTL {
			delete(o.pending, key)
		} else if oldest == "" || pending.created.Before(o.pending[oldest].created) {
			oldest = key
		}
	}
	if len(o.pending) >= oidcMaxPending {
		delete(o.pending, oldest)
	}
	o.pending[state] = a
	o.mu.Unlock()
	return state, conf.AuthCodeURL(state, oidc.Nonce(a.nonce), oauth2.S256ChallengeOption(a.verifier)), nil
}

func (o *previewOIDC) finish(ctx context.Context, state, code string) bool {
	o.mu.Lock()
	a, ok := o.pending[state]
	delete(o.pending, state)
	o.mu.Unlock()
	if !ok || time.Since(a.created) >= oidcPendingTTL || code == "" {
		return false
	}
	conf, verify, err := o.discover(ctx)
	if err != nil {
		return false
	}
	ctx = oidc.ClientContext(ctx, oidcClient)
	token, err := conf.Exchange(ctx, code, oauth2.VerifierOption(a.verifier))
	if err != nil {
		return false
	}
	raw, _ := token.Extra("id_token").(string)
	verified, err := verify.Verify(ctx, raw)
	if err != nil || verified.Nonce != a.nonce || verified.Subject == "" {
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

func (a *previewAuth) oidcPage(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), oidcClient.Timeout)
	defer cancel()
	if r.URL.Path == "/auth/login" {
		state, location, err := a.oidc.begin(ctx)
		if err != nil {
			authError(w, http.StatusBadGateway, "could not discover the OIDC provider")
			return
		}
		http.SetCookie(w, &http.Cookie{Name: oidcStateCookie, Value: state, Path: "/auth/callback", Secure: a.secure, HttpOnly: true, SameSite: http.SameSiteLaxMode, MaxAge: int(oidcPendingTTL / time.Second)})
		http.Redirect(w, r, location, http.StatusFound)
		return
	}
	q := r.URL.Query()
	state, err := r.Cookie(oidcStateCookie)
	if err != nil || state.Value != q.Get("state") || !a.oidc.finish(ctx, state.Value, q.Get("code")) {
		authError(w, http.StatusForbidden, "OIDC sign-in was refused")
		return
	}
	http.SetCookie(w, &http.Cookie{Name: oidcStateCookie, Path: "/auth/callback", Secure: a.secure, HttpOnly: true, SameSite: http.SameSiteLaxMode, MaxAge: -1})
	a.mu.Lock()
	a.setSession(w, time.Now())
	a.mu.Unlock()
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline'; frame-ancestors 'none'")
	_, _ = w.Write([]byte(`<!doctype html><meta charset=utf-8><title>Lists</title><script>location.replace('/')</script>`))
}
