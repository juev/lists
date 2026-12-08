package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/juev/lists/core"
)

const (
	sessionCookie  = "lists_session"
	sessionTTL     = 30 * 24 * time.Hour
	loginBodyLimit = 4 << 10
	loginLimit     = 5
	loginWindow    = time.Minute
	maxAuthEntries = 10000
)

type previewAuth struct {
	needsPassword, secure bool
	digest                [32]byte
	mu                    sync.Mutex
	attempts              map[string][]time.Time
	sessions              map[string]previewSession
	writeDB               *sql.DB
	tokens                *tokenRegistry
	oidc                  *previewOIDC
	push                  *pushRegistry
	syncPass              func(context.Context) (core.SyncReport, error)
	syncFailure           string
}

type previewSession struct {
	until   time.Time
	history *core.ActionHistory
}

type sessionHistoryKey struct{}
type tokenRequestKey struct{}

func missingWriteMarker(r *http.Request) bool {
	return r.Header.Values("X-Lists") == nil && r.Context().Value(tokenRequestKey{}) == nil
}

func previewAuthFromEnv() (*previewAuth, error) {
	public := os.Getenv("LISTS_WEB_URL")
	a := newPreviewAuth(os.Getenv("LISTS_WEB_PASSWORD"), strings.HasPrefix(strings.ToLower(public), "https://"))
	if issuer := os.Getenv("LISTS_OIDC_ISSUER"); issuer != "" {
		o, err := newPreviewOIDC(issuer, public, os.Getenv("LISTS_OIDC_CLIENT_ID"), os.Getenv("LISTS_OIDC_CLIENT_SECRET"), os.Getenv("LISTS_OIDC_ALLOW"))
		if err != nil {
			return nil, err
		}
		a.oidc = o
	}
	return a, nil
}

func (a *previewAuth) requiresSession() bool { return a.needsPassword || a.oidc != nil }

func newPreviewAuth(password string, secure bool) *previewAuth {
	return &previewAuth{needsPassword: password != "", secure: secure, digest: sha256.Sum256([]byte(password)), attempts: map[string][]time.Time{}, sessions: map[string]previewSession{}}
}

func jsonReply(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func authError(w http.ResponseWriter, status int, msg string) {
	jsonReply(w, status, map[string]string{"error": msg})
}

func (a *previewAuth) guard(next http.Handler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/auth/methods":
			jsonReply(w, http.StatusOK, map[string]bool{"password": a.needsPassword, "oidc": a.oidc != nil})
			return
		case a.oidc != nil && r.Method == http.MethodGet && (r.URL.Path == "/auth/login" || r.URL.Path == "/auth/callback"):
			a.oidcPage(w, r)
			return
		case strings.HasPrefix(r.URL.Path, "/auth/"):
			authError(w, http.StatusNotFound, "not found")
			return
		case r.Method == http.MethodPost && r.URL.Path == "/api/login":
			a.login(w, r)
			return
		}
		if secret, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer "); ok {
			if request := a.bearer(w, r, strings.TrimSpace(secret)); request != nil {
				next.ServeHTTP(w, request)
			}
			return
		}
		var token string
		if cookie, err := r.Cookie(sessionCookie); err == nil {
			token = cookie.Value
		}
		if a.requiresSession() || r.URL.Path == "/api/logout" {
			a.mu.Lock()
			session := a.sessions[token]
			valid := session.until.After(time.Now())
			if !valid {
				delete(a.sessions, token)
			}
			a.mu.Unlock()
			if a.requiresSession() && !valid {
				authError(w, http.StatusUnauthorized, "login required")
				return
			}
			if valid && session.history != nil {
				r = r.WithContext(context.WithValue(r.Context(), sessionHistoryKey{}, session.history))
			}
		}
		if r.Method == http.MethodPost && r.URL.Path == "/api/logout" {
			if r.Header.Values("X-Lists") == nil {
				authError(w, http.StatusBadRequest, "missing X-Lists header")
				return
			}
			a.mu.Lock()
			delete(a.sessions, token)
			a.mu.Unlock()
			jsonReply(w, http.StatusOK, map[string]bool{"ok": true})
			return
		}
		next.ServeHTTP(w, r)
	}
}

func (a *previewAuth) bearer(w http.ResponseWriter, r *http.Request, secret string) *http.Request {
	if a.tokens == nil {
		authError(w, http.StatusUnauthorized, "unknown or revoked token")
		return nil
	}
	host, _, _ := net.SplitHostPort(r.RemoteAddr)
	a.mu.Lock()
	defer a.mu.Unlock()
	now := time.Now()
	times := recentAttempts(a.attempts[host], now)
	if len(times) >= loginLimit {
		replyLimited(w, loginWindow-now.Sub(times[0]), "too many requests")
		return nil
	}
	caller, history, wait := a.tokens.use(secret, now, a.writeDB)
	if caller.ID == "" {
		a.noteLoginFailure(host, times, now)
		authError(w, http.StatusUnauthorized, "unknown or revoked token")
		return nil
	}
	if wait > 0 {
		replyLimited(w, wait, "too many requests")
		return nil
	}
	path := r.URL.Path
	if path == "/api/logout" || strings.HasPrefix(path, "/api/tokens") || strings.HasPrefix(path, "/api/notifications") {
		authError(w, http.StatusForbidden, "this needs a session of the web interface")
		return nil
	}
	if caller.Scope == "read" && r.Method != http.MethodGet && r.Method != http.MethodHead {
		authError(w, http.StatusForbidden, "this token may only read")
		return nil
	}
	ctx := context.WithValue(r.Context(), tokenRequestKey{}, true)
	if history != nil {
		ctx = context.WithValue(ctx, sessionHistoryKey{}, history)
	}
	return r.WithContext(ctx)
}

func recentAttempts(times []time.Time, now time.Time) []time.Time {
	for len(times) > 0 && now.Sub(times[0]) >= loginWindow {
		times = times[1:]
	}
	return times
}

func replyLimited(w http.ResponseWriter, wait time.Duration, message string) {
	w.Header().Set("Retry-After", strconv.Itoa(int(wait/time.Second)+1))
	authError(w, http.StatusTooManyRequests, message)
}

func (a *previewAuth) noteLoginFailure(host string, times []time.Time, now time.Time) {
	if len(a.attempts) >= maxAuthEntries && len(times) == 0 {
		oldest := now
		var key string
		for ip, attempts := range a.attempts {
			if last := attempts[len(attempts)-1]; last.Before(oldest) {
				key, oldest = ip, last
			}
		}
		delete(a.attempts, key)
	}
	a.attempts[host] = append(times, now)
}

func (a *previewAuth) login(w http.ResponseWriter, r *http.Request) {
	if r.ContentLength > loginBodyLimit {
		authError(w, http.StatusRequestEntityTooLarge, "too large")
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, loginBodyLimit))
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			authError(w, http.StatusRequestEntityTooLarge, "too large")
		} else {
			authError(w, http.StatusBadRequest, "could not read login")
		}
		return
	}
	var payload map[string]json.RawMessage
	var given *string
	valid := json.Unmarshal(body, &payload) == nil && json.Unmarshal(payload["password"], &given) == nil && given != nil
	host, _, _ := net.SplitHostPort(r.RemoteAddr)
	a.mu.Lock()
	defer a.mu.Unlock()
	now := time.Now()
	times := recentAttempts(a.attempts[host], now)
	if len(times) >= loginLimit {
		replyLimited(w, loginWindow-now.Sub(times[0]), "too many failed logins")
		return
	}
	if a.requiresSession() {
		var received [32]byte
		if given != nil {
			received = sha256.Sum256([]byte(*given))
		}
		if !a.needsPassword || subtle.ConstantTimeCompare(received[:], a.digest[:]) != 1 || !valid {
			a.noteLoginFailure(host, times, now)
			authError(w, http.StatusUnauthorized, "wrong password")
			return
		}
	}
	delete(a.attempts, host)
	a.setSession(w, now)
	jsonReply(w, http.StatusOK, map[string]bool{"ok": true})
}

func (a *previewAuth) setSession(w http.ResponseWriter, now time.Time) {
	if len(a.sessions) >= maxAuthEntries {
		oldest := now.Add(sessionTTL)
		var key string
		for token, session := range a.sessions {
			until := session.until
			if !until.After(now) {
				delete(a.sessions, token)
			} else if until.Before(oldest) {
				key, oldest = token, until
			}
		}
		if len(a.sessions) >= maxAuthEntries {
			delete(a.sessions, key)
		}
	}
	var raw [32]byte
	rand.Read(raw[:])
	token := hex.EncodeToString(raw[:])
	session := previewSession{until: now.Add(sessionTTL)}
	if a.writeDB != nil {
		session.history = core.NewHistory(a.writeDB)
	}
	a.sessions[token] = session
	http.SetCookie(w, &http.Cookie{Name: sessionCookie, Value: token, Path: "/", HttpOnly: true, Secure: a.secure, SameSite: http.SameSiteStrictMode, MaxAge: int(sessionTTL / time.Second)})
}
