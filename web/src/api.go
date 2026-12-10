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
	"log"
	"net"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/juev/lists/web/internal/store"
	"golang.org/x/text/cases"
	"golang.org/x/text/language"
)

const (
	sessionCookie = "lists_session"
	loginWindow   = time.Minute
	loginLimit    = 5
	loginClients  = 10000
	loginMaxBody  = 4096
	callMaxBody   = 64 * 1024 * 1024
	// R150: a token create or revoke body is as small as Rust's json_body limit.
	tokenMaxBody = 16 * 1024
)

// sessionTTL is how long a login lasts. It is a variable, not a constant,
// because a test that exercises a session expiring while a request is in
// flight pins a short lifetime; production reads the same value everywhere.
var sessionTTL = 30 * 24 * time.Hour

func apiJSON(w http.ResponseWriter, status int, value any) {
	if reply, ok := w.(*replyValue); ok {
		reply.status = status
		reply.value = value
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func apiError(w http.ResponseWriter, status int, message string) {
	apiJSON(w, status, map[string]string{"error": message})
}

// replyValue records a /api/call reply instead of encoding it, so the session
// lock can be released before anything reaches the client. It holds the status
// and the value, never the encoded response: the bytes are produced once, on
// the real ResponseWriter, after the lock is free. A client that stops reading
// therefore cannot hold the shared lock, and a large reply is not copied into
// an intermediate buffer.
type replyValue struct {
	status int
	value  any
}

func (r *replyValue) Header() http.Header { return http.Header{} }

func (r *replyValue) WriteHeader(status int) {
	if r.status == 0 {
		r.status = status
	}
}

// Write is unreachable: apiJSON and apiError store the value instead of
// encoding it. Returning an error makes an accidental direct write fail loudly
// rather than silently dropping response bytes.
func (r *replyValue) Write([]byte) (int, error) {
	return 0, errors.New("reply is encoded after the session lock is released")
}

func requestTime(r *http.Request) time.Time {
	return requestTimeAt(r, time.Now())
}

// requestTimeAt is requestTime read at a given moment, so a test can cross a
// day boundary without waiting for one.
func requestTimeAt(r *http.Request, now time.Time) time.Time {
	if zone, err := strconv.Atoi(strings.TrimSpace(r.Header.Get("X-Lists-Zone"))); err == nil && zone >= -840 && zone <= 840 {
		return now.In(time.FixedZone("browser", zone*60))
	}
	return now
}

// exportClocks are the export's two dates, as the reference reads them: the
// body follows the browser's zone (R135), while the date in the file name is
// the server's own.
func exportClocks(r *http.Request, now time.Time) (time.Time, string) {
	return requestTimeAt(r, now), "Lists-" + now.Format("2006-01-02")
}

// exportQueryValue reads a query value the way the reference export route does:
// the first pair whose raw (undecoded) name matches, with plus and percent
// escapes decoded in the value. Keys are not decoded, a pair without '=' is
// ignored, and an invalid escape stays a literal percent sign instead of
// failing the request.
func exportQueryValue(rawQuery, name string) string {
	for _, pair := range strings.Split(rawQuery, "&") {
		key, value, ok := strings.Cut(pair, "=")
		if ok && key == name {
			return exportUnescape(value)
		}
	}
	return ""
}

// exportUnescape is the reference's percent_decode: %XX decodes when both
// characters name a byte the way u8::from_str_radix reads them (a leading +
// is allowed), '+' is a space, and an escape that names no byte stays literal.
func exportUnescape(value string) string {
	out := make([]byte, 0, len(value))
	for i := 0; i < len(value); {
		if value[i] == '%' && i+2 < len(value) {
			if b, ok := exportHexByte(value[i+1 : i+3]); ok {
				out = append(out, b)
				i += 3
				continue
			}
		}
		if value[i] == '+' {
			out = append(out, ' ')
		} else {
			out = append(out, value[i])
		}
		i++
	}
	return lossyUTF8(out)
}

// exportHexByte is u8::from_str_radix(text, 16) on the two characters after a
// percent sign, with the one sign that parser takes for an unsigned byte.
func exportHexByte(text string) (byte, bool) {
	if len(text) == 2 && text[0] == '+' {
		text = text[1:]
	}
	var value int
	for i := 0; i < len(text); i++ {
		digit, ok := exportHex(text[i])
		if !ok {
			return 0, false
		}
		value = value*16 + int(digit)
	}
	return byte(value), true
}

// lossyUTF8 replaces each maximal invalid UTF-8 subpart with U+FFFD, as the
// reference's String::from_utf8_lossy does; strings.ToValidUTF8 would fold a
// run of separately invalid bytes into one replacement.
func lossyUTF8(text []byte) string {
	var out strings.Builder
	out.Grow(len(text))
	for len(text) != 0 {
		r, size := utf8.DecodeRune(text)
		if r != utf8.RuneError || size > 1 {
			out.WriteRune(r)
			text = text[size:]
			continue
		}
		out.WriteRune(utf8.RuneError)
		text = text[invalidUTF8Len(text):]
	}
	return out.String()
}

// invalidUTF8Len is the length of the maximal invalid subpart at the start of
// text: the bytes one U+FFFD replaces.
func invalidUTF8Len(text []byte) int {
	c := text[0]
	low, high, need := byte(0x80), byte(0xBF), 0
	switch {
	case c >= 0xC2 && c <= 0xDF:
		need = 1
	case c == 0xE0:
		need, low = 2, 0xA0
	case c >= 0xE1 && c <= 0xEC:
		need = 2
	case c == 0xED:
		need, high = 2, 0x9F
	case c >= 0xEE && c <= 0xEF:
		need = 2
	case c == 0xF0:
		need, low = 3, 0x90
	case c >= 0xF1 && c <= 0xF3:
		need = 3
	case c == 0xF4:
		need, high = 3, 0x8F
	default:
		return 1
	}
	for i := 1; i <= need; i++ {
		if i >= len(text) {
			return len(text)
		}
		if text[i] < low || text[i] > high {
			return i
		}
		low, high = 0x80, 0xBF
	}
	return need + 1
}

func exportHex(c byte) (byte, bool) {
	switch {
	case c >= '0' && c <= '9':
		return c - '0', true
	case c >= 'a' && c <= 'f':
		return c - 'a' + 10, true
	case c >= 'A' && c <= 'F':
		return c - 'A' + 10, true
	default:
		return 0, false
	}
}

// isTokenChar reports whether b is an HTTP token character (RFC 7230 tchar).
// An authentication scheme is exactly such a token, and only ASCII counts.
func isTokenChar(b byte) bool {
	switch {
	case b >= '0' && b <= '9', b >= 'a' && b <= 'z', b >= 'A' && b <= 'Z':
		return true
	}
	switch b {
	case '!', '#', '$', '%', '&', '\'', '*', '+', '-', '.', '^', '_', '`', '|', '~':
		return true
	}
	return false
}

// splitAuthValue splits one Authorization value into an auth-scheme and its
// credential. The scheme is an HTTP token and only ASCII SP and HTAB separate
// it from the credential, as HTTP defines; Unicode whitespace, control bytes
// and non-ASCII bytes are not separators and are refused rather than folded
// into a scheme or secret. A credential may contain any visible ASCII, which
// keeps a well-formed non-Bearer (Basic, Digest, …) value on the cookie path.
// A further separator means a second credential was folded in without a comma.
func splitAuthValue(value string) (scheme, credential string, extra, malformed bool) {
	i := 0
	for i < len(value) && isTokenChar(value[i]) {
		i++
	}
	if i == 0 {
		// An empty value names no credential; anything else starts with a byte
		// that cannot begin an HTTP scheme.
		return "", "", false, value != ""
	}
	scheme = value[:i]
	j := i
	for j < len(value) && (value[j] == ' ' || value[j] == '	') {
		j++
	}
	if j == i && j < len(value) {
		// A credential is separated from its scheme by at least one SP or
		// HTAB. A non-empty tail without one (Basic:secret, Bearer/secret) is
		// not a valid credentials production, whatever the scheme; it must be
		// refused rather than treated as a bare scheme or folded into one.
		return "", "", false, true
	}
	rest := value[j:]
	for k := 0; k < len(rest); k++ {
		switch c := rest[k]; {
		case c == ' ' || c == '	':
			return scheme, rest[:k], true, false
		case c < 0x21 || c > 0x7e:
			return "", "", false, true
		}
	}
	return scheme, rest, false, false
}

// bearerSecret reports the token a request carries. Exactly one Authorization
// credential is interpreted, and the value must be unambiguous whatever the
// order of its schemes: a single value that folds several credentials together
// (a comma-separated list, or any value with more than two fields) is refused
// instead of guessed at. That check is made on the whole value before the
// scheme is considered, so a non-Bearer credential cannot hide a second
// credential behind it and silently fall back to a cookie.
//
// A lone Bearer header is always a supplied credential. Its scheme is matched
// without regard to case, as HTTP authentication schemes are, and a missing,
// empty, unknown or revoked secret is refused with 401. It never falls back to
// a cookie, so a broken token header cannot silently borrow a browser session.
// A lone well-formed non-Bearer credential is not a token and, as in the
// reference, leaves the request on the cookie path. A malformed value is
// refused with 400, also without a cookie fallback.
func bearerSecret(r *http.Request) (secret string, ok, refused bool) {
	values := r.Header.Values("Authorization")
	switch len(values) {
	case 0:
		return "", false, false
	case 1:
	default:
		return "", false, true
	}
	value := values[0]
	// A comma separates list elements in HTTP, and token68 has no comma. A
	// comma in the single value therefore means several credentials were
	// folded into it, whatever their schemes and order.
	if strings.Contains(value, ",") {
		return "", false, true
	}
	scheme, credential, extra, malformed := splitAuthValue(value)
	if malformed || extra {
		// Malformed bytes, or a second credential folded in: refuse instead of
		// choosing a scheme or borrowing a cookie.
		return "", false, true
	}
	if scheme == "" {
		return "", false, false
	}
	if !strings.EqualFold(scheme, "Bearer") {
		// Exactly one well-formed non-Bearer credential: the documented cookie
		// path.
		return "", false, false
	}
	return credential, true, false
}

func setRetryAfter(w http.ResponseWriter, wait time.Duration) {
	w.Header().Set("Retry-After", strconv.FormatInt(int64(wait/time.Second)+1, 10))
}

// hex4 decodes the four hexadecimal digits at the start of b and reports how
// many it consumed; fewer than four means the escape is malformed.
func hex4(b []byte) (uint32, int) {
	var r uint32
	for k := 0; k < 4; k++ {
		if k >= len(b) {
			return 0, k
		}
		var d uint32
		switch c := b[k]; {
		case c >= '0' && c <= '9':
			d = uint32(c - '0')
		case c >= 'a' && c <= 'f':
			d = uint32(c-'a') + 10
		case c >= 'A' && c <= 'F':
			d = uint32(c-'A') + 10
		default:
			return 0, k
		}
		r = r<<4 | d
	}
	return r, 4
}

// validJSONUnicode reports whether every \uXXXX escape in the JSON strings of
// data forms well-formed Unicode. encoding/json silently replaces an unpaired
// surrogate escape (\uD800 without its low half, or a lone \uDC00) with
// U+FFFD, which would corrupt a token name; such a document must be refused
// instead. A valid surrogate pair is kept, and a literal U+FFFD — the rune
// itself or \uFFFD — is valid and unchanged. Anything that is not an escape is
// left to json.Unmarshal to validate.
func validJSONUnicode(data []byte) bool {
	inString := false
	for i := 0; i < len(data); i++ {
		c := data[i]
		if !inString {
			if c == '"' {
				inString = true
			}
			continue
		}
		if c == '"' {
			inString = false
			continue
		}
		if c != '\\' {
			continue
		}
		if i+1 >= len(data) {
			return false
		}
		if data[i+1] != 'u' {
			i++ // any other escape: json.Unmarshal owns its validity
			continue
		}
		r, n := hex4(data[i+2:])
		if n != 4 {
			return false
		}
		i += 5 // now at the last hex digit; the loop consumes the next byte
		if r >= 0xDC00 && r <= 0xDFFF {
			return false // a low surrogate without a high one
		}
		if r >= 0xD800 && r <= 0xDBFF {
			// A high surrogate must be followed immediately by a low one.
			if i+6 >= len(data) || data[i+1] != '\\' || data[i+2] != 'u' {
				return false
			}
			low, n := hex4(data[i+3:])
			if n != 4 || low < 0xDC00 || low > 0xDFFF {
				return false
			}
			i += 6
		}
	}
	return true
}

// tokenString decodes one JSON string field. tokenArgs has already refused
// malformed bytes and unpaired surrogate escapes for a request body; this keeps
// the decode honest when fields are handed over directly, so a malformed escape
// can never silently become U+FFFD here. A missing or non-string field decodes
// to "" and is left to the caller's own validation.
func tokenString(raw json.RawMessage) (string, bool) {
	if len(raw) == 0 || !utf8.Valid(raw) || !validJSONUnicode(raw) {
		return "", false
	}
	var s string
	if json.Unmarshal(raw, &s) != nil {
		return "", false
	}
	return s, true
}

// tokenArgs reads the small JSON object of a token create or revoke request,
// matching body_within and json_body in the reference: a declared or actual
// body above tokenMaxBody is 413; unreadable bytes, invalid UTF-8, malformed
// Unicode escapes and invalid JSON are 400. JSON unmarshalling alone would
// replace invalid UTF-8 and unpaired surrogate escapes with U+FFFD and accept
// them, so the bytes are checked before they are parsed.
func tokenArgs(w http.ResponseWriter, r *http.Request) (map[string]json.RawMessage, bool) {
	if r.ContentLength > tokenMaxBody {
		apiError(w, 413, "too large")
		return nil, false
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, tokenMaxBody))
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			apiError(w, 413, "too large")
		} else {
			apiError(w, 400, "unreadable body")
		}
		return nil, false
	}
	var fields map[string]json.RawMessage
	if !utf8.Valid(body) || !validJSONUnicode(body) || json.Unmarshal(body, &fields) != nil {
		apiError(w, 400, "invalid JSON")
		return nil, false
	}
	return fields, true
}

// tokenStoreReply turns a token operation failure into the status the reference
// gives it: 400 for a bad name or scope, 500 for a failed write. The operator
// detail of a 500 (which may name a data path) goes to the log; the response
// keeps the public message and never echoes a credential.
func tokenStoreReply(w http.ResponseWriter, err error) {
	var failure *tokenError
	if errors.As(err, &failure) {
		if failure.status >= http.StatusInternalServerError && failure.detail != nil {
			log.Printf("lists-web: %s: %v", failure.message, failure.detail)
		}
		apiError(w, failure.status, failure.message)
		return
	}
	log.Printf("lists-web: token operation failed: %v", err)
	apiError(w, http.StatusInternalServerError, "token operation failed")
}

// attemptLedger remembers failed sign-ins per client for R134 and R152. The
// same entries count a wrong password and a wrong API token, so five failures
// through either route refuse both from that client.
//
// The number of remembered clients is bounded. When every entry is still
// inside the window, a new client's failure cannot be recorded: note reports a
// refusal for the whole window instead of forgetting the attempt. The caller
// must turn that request away. Entries with an active limit are never evicted
// to make room, so the bound cannot be abused to reset another client's
// failures. The caller holds the mutex that guards entries.
type attemptLedger struct {
	entries map[string][]time.Time
	limit   int
	clients int
	window  time.Duration
}

func newAttemptLedger(limit, clients int, window time.Duration) *attemptLedger {
	return &attemptLedger{
		entries: make(map[string][]time.Time),
		limit:   limit,
		clients: clients,
		window:  window,
	}
}

// trim forgets the client's failures that are already outside the window.
func (l *attemptLedger) trim(client string, now time.Time) []time.Time {
	times := l.entries[client]
	for len(times) != 0 && now.Sub(times[0]) >= l.window {
		times = times[1:]
	}
	return times
}

func (l *attemptLedger) wait(times []time.Time, now time.Time) time.Duration {
	wait := l.window - now.Sub(times[0])
	if wait < 0 {
		wait = 0
	}
	return wait
}

// note counts one failed attempt. It returns how long the client is refused,
// or zero when the failure was recorded.
func (l *attemptLedger) note(client string, now time.Time) time.Duration {
	times := l.trim(client, now)
	if len(times) >= l.limit {
		return l.wait(times, now)
	}
	if len(times) == 0 && len(l.entries) >= l.clients {
		for key, seen := range l.entries {
			if len(seen) == 0 || now.Sub(seen[len(seen)-1]) >= l.window {
				delete(l.entries, key)
			}
		}
		if len(l.entries) >= l.clients {
			// Every remembered client still has an active window. Dropping
			// this failure would let it proceed uncounted, so refuse it
			// instead; existing limits stay untouched.
			return l.window
		}
	}
	l.entries[client] = append(times, now)
	return 0
}

// refused reports whether the client is already refused, without counting
// anything.
func (l *attemptLedger) refused(client string, now time.Time) (time.Duration, bool) {
	times := l.trim(client, now)
	if len(times) == 0 {
		delete(l.entries, client)
		return 0, false
	}
	l.entries[client] = times
	if len(times) >= l.limit {
		return l.wait(times, now), true
	}
	return 0, false
}

func (l *attemptLedger) clear(client string) {
	delete(l.entries, client)
}

type webAuthConfig struct {
	password   string
	secure     bool
	trustProxy bool
	oidc       *oidcLogin
}

func (auth webAuthConfig) clientAddress(r *http.Request) string {
	if auth.trustProxy {
		values := r.Header.Values("X-Forwarded-For")
		if len(values) != 0 {
			// The trusted proxy appends its address entry to the end of the field.
			last := values[len(values)-1]
			if address := strings.TrimSpace(last[strings.LastIndexByte(last, ',')+1:]); address != "" {
				return address
			}
		}
	}
	host, _, _ := net.SplitHostPort(r.RemoteAddr)
	return host
}

func webRoutes(version string, db *sql.DB, dir, password string, secure bool, limits store.Limits) http.Handler {
	tokens, tokenErr := openAPITokens(dir)
	if tokenErr != nil {
		log.Printf("lists-web: %v", tokenErr)
	}
	return webRoutesWithTokens(version, db, dir, webAuthConfig{password: password, secure: secure}, limits, tokens, tokenErr, nil, nil)
}

// webRoutesWithTokens is webRoutes with the token list already opened, so the
// standalone server can refuse a malformed api-tokens.json before it starts
// serving and a test can hold the same list while a request is in flight.
func webRoutesWithTokens(version string, db *sql.DB, dir string, auth webAuthConfig, limits store.Limits, tokens *tokenStore, tokenErr error, push *pushRegistry, exchange *webSyncRuntime) http.Handler {
	routes := publicRoutes(version)
	var mu sync.Mutex
	sessions := make(map[string]time.Time)
	history := make(map[string][][]taskEdit)
	pushEdit := func(session string, edits []taskEdit) {
		stack := history[session]
		if len(stack) == 100 {
			stack = slices.Delete(stack, 0, 1)
		}
		history[session] = append(stack, edits)
	}
	ledger := newAttemptLedger(loginLimit, loginClients, loginWindow)
	expected := sha256.Sum256([]byte(auth.password))

	openSession := func(passwordClient *string) *http.Cookie {
		var secret [32]byte
		rand.Read(secret[:])
		token := hex.EncodeToString(secret[:])
		mu.Lock()
		if passwordClient != nil {
			ledger.clear(*passwordClient)
		}
		now := time.Now()
		for key, until := range sessions {
			if !now.Before(until) {
				delete(sessions, key)
				delete(history, key)
			}
		}
		sessions[token] = now.Add(sessionTTL)
		mu.Unlock()
		return &http.Cookie{Name: sessionCookie, Value: token, Path: "/", HttpOnly: true,
			Secure: auth.secure, SameSite: http.SameSiteStrictMode, MaxAge: int(sessionTTL / time.Second)}
	}

	// noteAttempt counts a failed sign-in, as R134 does. The same ledger
	// counts a wrong API token, so five bad tokens also refuse a password from
	// that client. A failure the ledger cannot record because it is full is
	// reported as a refusal, never silently dropped.
	noteAttempt := func(client string) time.Duration {
		mu.Lock()
		defer mu.Unlock()
		return ledger.note(client, time.Now())
	}
	// refused answers without counting anything, unlike noteAttempt.
	refused := func(client string) (time.Duration, bool) {
		mu.Lock()
		defer mu.Unlock()
		return ledger.refused(client, time.Now())
	}

	// checkLive is the one final credential check for a request whose body has
	// already been read. The caller holds mu, so the check and the write it
	// protects are one synchronized step. It reads the live session or token,
	// not the copy that admitted the request: a logout, an expiry, a revocation
	// or a narrowing to read that happened while the body was arriving is
	// refused here, before anything is committed.
	checkLive := func(caller *tokenCaller, cookie *http.Cookie, need tokenScope) (int, string) {
		if caller != nil {
			live, ok := tokens.current(caller.ID)
			if !ok {
				return http.StatusUnauthorized, "unknown or revoked token"
			}
			if live.Scope != need {
				return http.StatusForbidden, "this token may only read"
			}
			return 0, ""
		}
		if cookie == nil {
			return http.StatusUnauthorized, "login required"
		}
		until, ok := sessions[cookie.Value]
		if !ok || !time.Now().Before(until) {
			delete(sessions, cookie.Value)
			delete(history, cookie.Value)
			return http.StatusUnauthorized, "login required"
		}
		return 0, ""
	}

	routes.HandleFunc("GET /auth/methods", func(w http.ResponseWriter, _ *http.Request) {
		apiJSON(w, 200, map[string]bool{"password": auth.password != "", "oidc": auth.oidc != nil})
	})
	if auth.oidc != nil {
		auth.oidc.registerRoutes(routes, auth.secure, func() *http.Cookie { return openSession(nil) })
	}
	routes.HandleFunc("POST /api/login", func(w http.ResponseWriter, r *http.Request) {
		if r.ContentLength > loginMaxBody {
			apiError(w, 413, "too large")
			return
		}
		client := auth.clientAddress(r)
		if wait := noteAttempt(client); wait != 0 {
			setRetryAfter(w, wait)
			apiError(w, 429, "too many failed logins")
			return
		}
		body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, loginMaxBody))
		if err != nil {
			var tooLarge *http.MaxBytesError
			if errors.As(err, &tooLarge) {
				apiError(w, 413, "too large")
			} else {
				apiError(w, 400, "unreadable body")
			}
			return
		}
		var fields map[string]json.RawMessage
		var given string
		if auth.password == "" || json.Unmarshal(body, &fields) != nil || json.Unmarshal(fields["password"], &given) != nil {
			apiError(w, 401, "wrong password")
			return
		}
		digest := sha256.Sum256([]byte(given))
		if subtle.ConstantTimeCompare(expected[:], digest[:]) != 1 {
			apiError(w, 401, "wrong password")
			return
		}
		http.SetCookie(w, openSession(&client))
		apiJSON(w, 200, map[string]bool{"ok": true})
	})
	routes.HandleFunc("/api/", func(w http.ResponseWriter, r *http.Request) {
		// R151: a script comes with a token instead of a cookie. A token takes
		// precedence over any cookie on the same request, so a bad token is not
		// silently downgraded to a session.
		var cookie *http.Cookie
		var callerToken *tokenCaller
		actor := ""
		secret, hasToken, denied := bearerSecret(r)
		if denied {
			apiError(w, 400, "invalid Authorization header")
			return
		}
		if hasToken {
			if tokenErr != nil {
				apiError(w, 503, "token store unavailable")
				return
			}
			client := auth.clientAddress(r)
			// R152: unlike a password, a valid token is not counted in
			// advance; only a failed lookup is a failed sign-in attempt.
			if wait, tooMany := refused(client); tooMany {
				setRetryAfter(w, wait)
				apiError(w, 429, "too many requests")
				return
			}
			// Authorising the token and counting this request happen in one
			// hold of the token store's lock. A revocation therefore lands
			// either before the lookup (the token is unknown) or after the
			// count (revoke removes the count too); it cannot leave a recent
			// entry for a token that no longer exists.
			admitted, wait, live := tokens.admit(secret)
			callerToken = admitted
			if !live {
				// A wrong token is a failed sign-in. If the ledger is full of
				// active limits the failure cannot be recorded; refuse the
				// request rather than letting it through uncounted.
				if retry := noteAttempt(client); retry != 0 {
					setRetryAfter(w, retry)
					apiError(w, 429, "too many requests")
					return
				}
				apiError(w, 401, "unknown or revoked token")
				return
			}
			if admitted == nil {
				setRetryAfter(w, wait)
				apiError(w, 429, "too many requests")
				return
			}
			if r.URL.Path == "/api/logout" || strings.HasPrefix(r.URL.Path, "/api/tokens") ||
				strings.HasPrefix(r.URL.Path, "/api/notifications") {
				apiError(w, 403, "this needs a session of the web interface")
				return
			}
			if callerToken.Scope == tokenRead && r.Method != http.MethodGet && r.Method != http.MethodHead {
				apiError(w, 403, "this token may only read")
				return
			}
			actor = "token:" + callerToken.ID
		} else {
			var err error
			cookie, err = r.Cookie(sessionCookie)
			if err != nil {
				apiError(w, 401, "login required")
				return
			}
			mu.Lock()
			valid := time.Now().Before(sessions[cookie.Value])
			if !valid {
				delete(sessions, cookie.Value)
				delete(history, cookie.Value)
			}
			mu.Unlock()
			if !valid {
				apiError(w, 401, "login required")
				return
			}
			actor = cookie.Value
		}
		// A token is not sent by a browser on its own, so it needs no CSRF guard.
		if callerToken == nil && r.Method == http.MethodPost && len(r.Header.Values("X-Lists")) == 0 {
			apiError(w, 400, "missing X-Lists header")
			return
		}
		switch {
		case push != nil && r.Method == http.MethodGet && r.URL.Path == "/api/notifications/key":
			apiJSON(w, 200, map[string]string{"key": push.publicKey()})
		case push != nil && r.Method == http.MethodPost && r.URL.Path == "/api/notifications/test":
			args, ok := tokenArgs(w, r)
			if !ok {
				return
			}
			mu.Lock()
			status, message := checkLive(nil, cookie, tokenWrite)
			mu.Unlock()
			if status != 0 {
				apiError(w, status, message)
				return
			}
			endpoint, _ := tokenString(args["endpoint"])
			push.testDelivery(w, r, endpoint)
		case push != nil && r.Method == http.MethodPost &&
			(r.URL.Path == "/api/notifications/subscribe" || r.URL.Path == "/api/notifications/unsubscribe"):
			args, ok := tokenArgs(w, r) // The Rust notification and token routes share the small JSON limit.
			if !ok {
				return
			}
			mu.Lock()
			if status, message := checkLive(nil, cookie, tokenWrite); status != 0 {
				mu.Unlock()
				apiError(w, status, message)
				return
			}
			var reply any
			var err error
			if r.URL.Path == "/api/notifications/subscribe" {
				var settings pushSettings
				settings, err = push.subscribe(args)
				reply = map[string]pushSettings{"settings": settings}
			} else {
				endpoint, _ := tokenString(args["endpoint"])
				var known bool
				known, err = push.unsubscribe(endpoint)
				reply = map[string]bool{"ok": true, "known": known}
			}
			mu.Unlock()
			switch {
			case errors.Is(err, errInvalidSubscription):
				apiError(w, 400, err.Error())
			case err != nil:
				apiError(w, 500, "could not save push subscriptions")
			default:
				apiJSON(w, 200, reply)
			}
		case (r.Method == http.MethodGet || r.Method == http.MethodHead) && r.URL.Path == "/api/file":
			if db == nil {
				apiError(w, 503, "task store unavailable")
				return
			}
			serveAttachment(w, r, db, dir, exchange)
		case r.Method == http.MethodPost && r.URL.Path == "/api/upload":
			if db == nil {
				apiError(w, 503, "task store unavailable")
				return
			}
			serveUpload(w, r, db, dir, limits, uploadHistory{
				mu: &mu,
				// Called with mu held before any publication and again after
				// the upload's last filesystem step, immediately before its
				// COMMIT. /api/call and /api/logout take the same lock, so a
				// logout or an expiry cleanup cannot run between either check
				// and the history entry the upload appends: a session that
				// died while the body was still arriving leaves no attachment,
				// restores no existing blob and leaves no unreachable history
				// behind, and a login that expires while the publication is in
				// flight is caught at the last boundary.
				revalidate: func() error {
					if status, _ := checkLive(callerToken, cookie, tokenWrite); status != 0 {
						if callerToken != nil && status == http.StatusForbidden {
							return errUploadTokenReadOnly
						}
						return errUploadSessionGone
					}
					return nil
				},
				record: func(edits []taskEdit) {
					pushEdit(actor, edits)
					exchange.edited()
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/task":
			if db == nil {
				apiError(w, 503, "task store unavailable")
				return
			}
			id := r.URL.Query().Get("id")
			task, subs, files, err := store.TaskDetails(r.Context(), db, dir, id)
			switch {
			case errors.Is(err, sql.ErrNoRows):
				apiError(w, 404, "task "+id)
			case err != nil:
				apiError(w, 500, "could not read task")
			default:
				spans, tables := webMarkdown(task.Notes)
				apiJSON(w, 200, map[string]any{"task": task, "subtasks": subs, "attachments": files, "markdown": spans, "tables": tables})
			}
		case r.Method == http.MethodGet && r.URL.EscapedPath() == "/api/export":
			if db == nil {
				apiError(w, 503, "task store unavailable")
				return
			}
			// The reference matches its route on the raw path, so an escaped
			// spelling of it is the 404 below rather than this download.
			markdown := exportQueryValue(r.URL.RawQuery, "format") == "markdown"
			list := exportQueryValue(r.URL.RawQuery, "list")
			bodyTime, name := exportClocks(r, time.Now())
			var exported store.Export
			var err error
			if markdown {
				exported, err = store.BuildExportMarkdown(r.Context(), db, list, bodyTime)
			} else {
				exported, err = store.BuildExportJSON(r.Context(), db, dir, list, bodyTime)
			}
			// JSON reports a missing list and reads no task for it; the
			// reference Markdown export still writes only its heading.
			if errors.Is(err, store.ErrListNotFound) {
				apiError(w, 404, "not found: list "+list)
				return
			}
			if err != nil {
				apiError(w, 500, "could not export")
				return
			}
			contentType, filename := "application/json", name+".json"
			var body []byte
			if markdown {
				body = []byte(exported.Markdown())
				contentType, filename = "text/markdown; charset=utf-8", name+".md"
			} else if body, err = json.Marshal(exported); err != nil {
				apiError(w, 500, "could not export")
				return
			}
			w.Header().Set("Content-Type", contentType)
			w.Header().Set("Content-Disposition", `attachment; filename="`+filename+`"`)
			w.Header().Set("Cache-Control", "no-store")
			w.Header().Set("X-Content-Type-Options", "nosniff")
			w.Header().Set("Referrer-Policy", "no-referrer")
			w.WriteHeader(200)
			_, _ = w.Write(body)
		case r.Method == http.MethodPost && r.URL.EscapedPath() == "/api/import":
			if callerToken != nil {
				apiError(w, 403, "this needs a session of the web interface")
				return
			}
			if db == nil {
				apiError(w, 503, "task store unavailable")
				return
			}
			if r.ContentLength > callMaxBody {
				apiError(w, 413, "too large")
				return
			}
			body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, callMaxBody))
			if err != nil {
				var tooLarge *http.MaxBytesError
				if errors.As(err, &tooLarge) {
					apiError(w, 413, "too large")
				} else {
					apiError(w, 400, "unreadable body")
				}
				return
			}
			// I11 identifies the format from the bytes, never the file name.
			parsed, err := store.DecodeImportJSON(body)
			if err != nil {
				message := "invalid: not valid Lists JSON"
				switch {
				case errors.Is(err, store.ErrImportUTF8):
					message = "invalid: the file is not UTF-8 text"
				case errors.Is(err, store.ErrImportFormat):
					message = "invalid: unknown import format: expected Lists JSON"
				case errors.Is(err, store.ErrImportNewerVersion):
					message = "invalid: the export uses a newer Lists JSON version; update the app"
				}
				apiError(w, 400, message)
				return
			}
			// Read and validate outside the lock; serialize the live-session
			// check and the transaction with /api/call, uploads and logout.
			mu.Lock()
			if status, message := checkLive(callerToken, cookie, tokenWrite); status != 0 {
				mu.Unlock()
				apiError(w, status, message)
				return
			}
			report, err := writeListsImport(r.Context(), db, parsed, time.Now())
			mu.Unlock()
			if err != nil {
				apiError(w, 500, "could not import Lists JSON")
				return
			}
			exchange.edited()
			apiJSON(w, 200, report)
		case r.Method == http.MethodGet && (r.URL.Path == "/api/tasks" || r.URL.Path == "/api/overview"):
			if db == nil {
				apiError(w, 503, "task store unavailable")
				return
			}
			now := requestTime(r)
			if r.URL.Path == "/api/overview" {
				waiting, err := exchange.waitingAttachments(r.Context())
				if err != nil {
					apiError(w, 500, "could not read overview")
					return
				}
				overview, err := store.Overview(r.Context(), db, now, exchange != nil, waiting)
				if err != nil {
					apiError(w, 500, "could not read overview")
					return
				}
				apiJSON(w, 200, overview)
				return
			}
			scope := r.URL.Query().Get("scope")
			var rows any
			var err error
			switch scope {
			case "completed", "wontdo":
				rows, err = store.CompletedTasks(r.Context(), db, scope == "wontdo")
			case "trash":
				rows, err = store.TrashTasks(r.Context(), db)
			case "upcoming":
				rows, err = store.UpcomingTasks(r.Context(), db, now)
			case "all":
				rows, err = store.AllTasks(r.Context(), db, now)
			case "today":
				rows, err = store.TodayTasks(r.Context(), db, now)
			case "inbox":
				rows, err = store.ListTasks(r.Context(), db, now, "inbox")
			default:
				kind, id, ok := strings.Cut(scope, ":")
				if !ok {
					apiError(w, 400, "bad scope")
					return
				}
				switch kind {
				case "list":
					rows, err = store.ListTasks(r.Context(), db, now, id)
				case "project":
					rows, err = store.ProjectTasks(r.Context(), db, now, id)
				case "search":
					rows, err = store.SearchTasks(r.Context(), db, id)
				case "tag":
					rows, err = store.TagTasks(r.Context(), db, now, id)
				case "filter":
					rows, err = store.FilterTasks(r.Context(), db, now, id)
				default:
					apiError(w, 400, "bad scope")
					return
				}
			}
			if errors.Is(err, sql.ErrNoRows) {
				kind, id, ok := strings.Cut(scope, ":")
				if !ok {
					kind, id = "list", scope
				}
				apiError(w, 404, kind+" "+id)
				return
			}
			if errors.Is(err, store.ErrTitleSort) {
				apiError(w, 501, err.Error())
				return
			}
			if err != nil {
				apiError(w, 500, "could not read tasks")
				return
			}
			apiJSON(w, 200, rows)
		case r.Method == http.MethodPost && r.URL.Path == "/api/call":
			if db == nil {
				apiError(w, 503, "task store unavailable")
				return
			}
			body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, callMaxBody))
			if err != nil {
				var tooLarge *http.MaxBytesError
				if errors.As(err, &tooLarge) {
					apiError(w, 413, "too large")
				} else {
					apiError(w, 400, "unreadable body")
				}
				return
			}
			var fields map[string]json.RawMessage
			var op string
			if !utf8.Valid(body) || json.Unmarshal(body, &fields) != nil || json.Unmarshal(fields["op"], &op) != nil || op == "" {
				apiError(w, 400, "invalid operation")
				return
			}
			if op == "sync" {
				ctx := r.Context()
				if exchange != nil {
					deadline := time.Now().Add(webSyncRequestTimeout)
					controller := http.NewResponseController(w)
					if err := controller.SetWriteDeadline(deadline.Add(serverWriteTimeout)); err != nil && !errors.Is(err, http.ErrNotSupported) {
						apiError(w, 500, "could not set sync response deadline")
						return
					}
					var cancel context.CancelFunc
					ctx, cancel = context.WithDeadline(ctx, deadline)
					defer cancel()
				}
				var status int
				report, err := exchange.syncNow(ctx, requestTime(r), func() error {
					mu.Lock()
					defer mu.Unlock()
					code, message := checkLive(callerToken, cookie, tokenWrite)
					status = code
					if status != 0 {
						return errors.New(message)
					}
					return nil
				})
				if err != nil {
					switch {
					case errors.Is(err, errWebSyncFailed):
						status = http.StatusBadGateway
					case errors.Is(err, context.DeadlineExceeded):
						status = http.StatusGatewayTimeout
					case status == 0:
						status = http.StatusInternalServerError
					}
					apiError(w, status, err.Error())
					return
				}
				apiJSON(w, http.StatusOK, map[string]int{"pulled": report.Pulled, "pushed": report.Pushed})
				return
			}
			// The reply value is deferred, not encoded, so the session lock is
			// released before anything reaches the client, as it is for the
			// body read above: an unbounded write must not hold other
			// sessions out, and a large reply must not be copied into an
			// intermediate buffer. The value is encoded on the real writer
			// after the unlock, preserving the status and headers apiJSON and
			// apiError set for every branch.
			client, reply := w, &replyValue{}
			w = reply
			mu.Lock()
			defer func() {
				mu.Unlock()
				if reply.status == 0 {
					reply.status = http.StatusOK
				}
				if reply.status == http.StatusOK {
					exchange.edited()
				}
				apiJSON(client, reply.status, reply.value)
			}()
			if status, message := checkLive(callerToken, cookie, tokenWrite); status != 0 {
				apiError(w, status, message)
				return
			}
			stack := history[actor]
			switch op {
			case "renameList", "setListColor", "setListSort", "setListShowDone":
				var id string
				if json.Unmarshal(fields["id"], &id) != nil || id == "" || len(id) > 200 {
					apiError(w, 400, "invalid list id")
					return
				}
				var key string
				var value any
				var text *string
				_ = json.Unmarshal(fields["value"], &text)
				switch op {
				case "renameList":
					if text == nil || strings.TrimSpace(*text) == "" {
						apiError(w, 400, errListName.Error())
						return
					}
					key, value = "name", strings.TrimSpace(*text)
				case "setListColor":
					key, value = "color", ""
					if text != nil {
						value = *text
					}
				case "setListSort":
					if text == nil {
						apiError(w, 400, "value")
						return
					}
					key, value = "sort", "manual"
					switch *text {
					case "due", "start", "priority":
						value = *text
					case "title":
						apiError(w, 501, store.ErrTitleSort.Error())
						return
					}
				case "setListShowDone":
					var show bool
					_ = json.Unmarshal(fields["value"], &show)
					key, value = "show_done", show
				}
				raw, _ := json.Marshal(value)
				_, err := writeField(r.Context(), db, "list", id, key, string(raw), "", time.Now())
				switch {
				case errors.Is(err, sql.ErrNoRows):
					apiError(w, 404, "list not found")
				case err != nil:
					apiError(w, 500, "could not update list")
				default:
					apiJSON(w, 200, map[string]bool{"ok": true})
				}
			case "createFilter", "updateFilter":
				var name string
				if json.Unmarshal(fields["name"], &name) != nil || strings.TrimSpace(name) == "" {
					apiError(w, 400, "filter name is empty")
					return
				}
				spec, err := store.NormalizeFilter(fields["spec"])
				if err != nil {
					apiError(w, 400, err.Error())
					return
				}
				if op == "updateFilter" {
					var id string
					if json.Unmarshal(fields["id"], &id) != nil || id == "" || len(id) > 200 {
						apiError(w, 400, "invalid filter id")
						return
					}
					switch err := updateFilter(r.Context(), db, id, strings.TrimSpace(name), spec, time.Now()); {
					case errors.Is(err, sql.ErrNoRows):
						apiError(w, 404, "filter not found")
					case err != nil:
						apiError(w, 500, "could not update filter")
					default:
						apiJSON(w, 200, map[string]bool{"ok": true})
					}
					return
				}
				id, err := createFilter(r.Context(), db, strings.TrimSpace(name), spec, time.Now())
				if err != nil {
					apiError(w, 500, "could not create filter")
					return
				}
				apiJSON(w, 200, map[string]string{"id": id})
			case "emptyTrash", "clearCompleted":
				predicate := store.TrashPredicate
				var args []any
				if op == "clearCompleted" {
					predicate = store.CompletedPredicate
					if raw := fields["before"]; len(raw) != 0 && string(raw) != "null" {
						var before string
						if json.Unmarshal(raw, &before) != nil || len(before) != len(time.DateOnly) {
							apiError(w, 400, "invalid cutoff date")
							return
						}
						if _, err := time.Parse(time.DateOnly, before); err != nil {
							apiError(w, 400, "invalid cutoff date")
							return
						}
						predicate += ` AND substr(t.done,1,10) < ?`
						args = []any{before}
					}
				}
				removed, err := purgeTasks(r.Context(), db, time.Now(), predicate, args...)
				if err != nil {
					apiError(w, 500, "could not purge tasks")
					return
				}
				apiJSON(w, 200, map[string]int{"removed": removed})
			case "deleteFilter", "removeAttachment":
				kind := "filter"
				if op == "removeAttachment" {
					kind = "attachment"
				}
				var id string
				if json.Unmarshal(fields["id"], &id) != nil || id == "" || len(id) > 200 {
					apiError(w, 400, "invalid "+kind+" id")
					return
				}
				edit, err := writeField(r.Context(), db, kind, id, "deleted", "true", "", time.Now())
				if err != nil {
					apiError(w, 500, "could not delete "+kind)
					return
				}
				if kind == "attachment" {
					pushEdit(actor, []taskEdit{edit})
				}
				apiJSON(w, 200, map[string]bool{"ok": true})
			case "deleteList":
				var id string
				if json.Unmarshal(fields["id"], &id) != nil || id == "" || len(id) > 200 {
					apiError(w, 400, "invalid list id")
					return
				}
				switch err := deleteList(r.Context(), db, id, time.Now()); {
				case errors.Is(err, errDeleteInbox):
					apiError(w, 400, err.Error())
				case errors.Is(err, sql.ErrNoRows):
					apiError(w, 404, "list not found")
				case err != nil:
					apiError(w, 500, "could not delete list")
				default:
					apiJSON(w, 200, map[string]bool{"ok": true})
				}
			case "createList":
				var name string
				if json.Unmarshal(fields["name"], &name) != nil {
					apiError(w, 400, "missing name")
					return
				}
				list, err := createList(r.Context(), db, name, time.Now())
				switch {
				case errors.Is(err, errListName):
					apiError(w, 400, err.Error())
				case err != nil:
					apiError(w, 500, "could not create list")
				default:
					apiJSON(w, 200, list)
				}
			case "addSubtask", "quickAdd", "createProject", "duplicate":
				var target, text string
				var task store.OpenTask
				var edits []taskEdit
				var err error
				now := requestTime(r)
				switch op {
				case "duplicate":
					var id string
					if json.Unmarshal(fields["id"], &id) != nil || id == "" || len(id) > 200 {
						apiError(w, 400, errInvalidTaskID.Error())
						return
					}
					task, edits, err = duplicateTask(r.Context(), db, id, now)
				case "addSubtask":
					if json.Unmarshal(fields["parent"], &target) != nil || target == "" || len(target) > 200 {
						apiError(w, 400, errInvalidTaskID.Error())
						return
					}
					if json.Unmarshal(fields["title"], &text) != nil {
						apiError(w, 400, errInvalidTitle.Error())
						return
					}
					task, edits, err = createSubtask(r.Context(), db, target, text, now)
				case "quickAdd":
					if json.Unmarshal(fields["text"], &text) != nil {
						apiError(w, 400, "missing text")
						return
					}
					_ = json.Unmarshal(fields["scope"], &target)
					task, edits, err = quickAdd(r.Context(), db, text, target, now)
				case "createProject":
					if json.Unmarshal(fields["title"], &text) != nil {
						apiError(w, 400, errInvalidTitle.Error())
						return
					}
					_ = json.Unmarshal(fields["scope"], &target)
					task, edits, err = createProject(r.Context(), db, text, target, now)
				}
				switch {
				case errors.Is(err, errInvalidTitle), errors.Is(err, errNestedSubtask), errors.Is(err, errQuickTag):
					apiError(w, 400, err.Error())
				case errors.Is(err, sql.ErrNoRows):
					apiError(w, 404, "creation target not found")
				case err != nil:
					apiError(w, 500, "could not create task")
				default:
					pushEdit(actor, edits)
					apiJSON(w, 200, task)
				}
			case "setTitle", "setNotes", "setPriority", "setStart", "setDue", "setRemind", "setRepeat", "addTag", "removeTag", "delete", "restore", "setProject":
				field := strings.ToLower(strings.TrimPrefix(op, "set"))
				var id string
				if json.Unmarshal(fields["id"], &id) != nil {
					apiError(w, 400, errInvalidTaskID.Error())
					return
				}
				var edit taskEdit
				var err error
				if op == "addTag" || op == "removeTag" {
					var value string
					if json.Unmarshal(fields["value"], &value) != nil {
						apiError(w, 400, "missing value")
						return
					}
					name := cases.Lower(language.Und).String(strings.TrimLeft(strings.TrimSpace(value), "#"))
					field = "tag:" + name
					if name == "" || (op == "addTag" && strings.ContainsFunc(name, unicode.IsSpace)) {
						apiError(w, 400, "a tag is one word")
						return
					}
					if len(field) > 200 {
						apiError(w, 400, "a tag is longer than 196 bytes")
						return
					}
					edit, err = writeField(r.Context(), db, "task", id, field, strconv.FormatBool(op == "addTag"), "", time.Now())
				} else if op == "delete" || op == "restore" {
					field = "deleted"
					edit, err = writeField(r.Context(), db, "task", id, field, strconv.FormatBool(op == "delete"), "", time.Now())
				} else if field == "repeat" {
					value := string(fields["value"])
					if value == "" {
						value = "null"
					}
					edit, err = writeField(r.Context(), db, "task", id, field, value, "", time.Now())
				} else if field == "project" {
					var project bool
					_ = json.Unmarshal(fields["value"], &project)
					edit, err = writeField(r.Context(), db, "task", id, field, strconv.FormatBool(project), "", time.Now())
				} else if field == "priority" {
					var priority int64
					if json.Unmarshal(fields["value"], &priority) != nil || priority < 1 || priority > 3 {
						priority = 0
					}
					edit, err = writeField(r.Context(), db, "task", id, field, strconv.FormatInt(priority, 10), "", time.Now())
				} else {
					var text string
					if err := json.Unmarshal(fields["value"], &text); err != nil && field == "title" {
						apiError(w, 400, errInvalidTitle.Error())
						return
					}
					edit, err = editTaskText(r.Context(), db, id, field, text, time.Now())
				}
				switch {
				case errors.Is(err, errInvalidTaskID), errors.Is(err, errInvalidTitle), errors.Is(err, errInvalidMoment), errors.Is(err, errInvalidRepeat), errors.Is(err, errSubtaskField), errors.Is(err, errNestedProject), errors.Is(err, errProjectHasTasks):
					apiError(w, 400, err.Error())
				case errors.Is(err, sql.ErrNoRows):
					apiError(w, 404, "task "+id)
				case err != nil:
					apiError(w, 500, "could not write task")
				default:
					if (field == "title" || field == "notes") && len(stack) != 0 && len(stack[len(stack)-1]) == 1 {
						last := &stack[len(stack)-1][0]
						if last.id == id && last.field == field && last.written == edit.previousStamp {
							last.written = edit.written
							apiJSON(w, 200, map[string]bool{"ok": true})
							return
						}
					}
					pushEdit(actor, []taskEdit{edit})
					apiJSON(w, 200, map[string]bool{"ok": true})
				}
			case "setKeepDone":
				var day string
				var value string
				if json.Unmarshal(fields["value"], &day) == nil && day == "day" {
					value = `"day"`
				} else {
					var seconds *uint64
					if json.Unmarshal(fields["value"], &seconds) != nil || seconds == nil {
						apiError(w, 400, "value")
						return
					}
					n := min(*seconds, 24*60*60)
					if n%60 == 0 {
						value = strconv.FormatUint(n/60, 10)
					} else {
						value = strconv.Quote(strconv.FormatUint(n, 10) + "s")
					}
				}
				if _, err := writeField(r.Context(), db, "settings", "app", "keep_done", value, "", time.Now()); err != nil {
					apiError(w, 500, "could not change completed-task retention")
					return
				}
				apiJSON(w, 200, map[string]bool{"ok": true})
			case "setTodaySort":
				var mode string
				_ = json.Unmarshal(fields["value"], &mode)
				switch mode {
				case "manual", "due", "start", "priority":
				case "title":
					apiError(w, 501, store.ErrTitleSort.Error())
					return
				default:
					apiError(w, 400, "value")
					return
				}
				if _, err := writeField(r.Context(), db, "list", "inbox", "today_sort", strconv.Quote(mode), "", time.Now()); err != nil {
					apiError(w, 500, "could not change Today sort")
					return
				}
				apiJSON(w, 200, map[string]bool{"ok": true})
			case "moveTodayTasks":
				var group string
				var ids []string
				var after *string
				if json.Unmarshal(fields["group"], &group) != nil || group != "current" && group != "overdue" {
					apiError(w, 400, "group")
					return
				}
				if json.Unmarshal(fields["ids"], &ids) != nil || len(ids) == 0 {
					apiError(w, 400, "ids")
					return
				}
				if raw := fields["after"]; raw != nil && (json.Unmarshal(raw, &after) != nil || after != nil && *after == "") {
					apiError(w, 400, "after")
					return
				}
				edit, err := moveTodayTasks(r.Context(), db, group, ids, after, requestTime(r))
				switch {
				case errors.Is(err, errTodayManual), errors.Is(err, errTodayMoved), errors.Is(err, errTodayDestination):
					apiError(w, 400, err.Error())
				case err != nil:
					apiError(w, 500, "could not reorder Today tasks")
				default:
					if edit.written != "" {
						pushEdit(actor, []taskEdit{edit})
					}
					apiJSON(w, 200, map[string]bool{"ok": true})
				}
			case "moveToList", "moveToProject":
				var id, target string
				if json.Unmarshal(fields["id"], &id) != nil || id == "" || len(id) > 200 {
					apiError(w, 400, errInvalidTaskID.Error())
					return
				}
				key := "list"
				intoProject := op == "moveToProject"
				if intoProject {
					key = "project"
				}
				if json.Unmarshal(fields[key], &target) != nil || target == "" {
					apiError(w, 400, "missing "+key)
					return
				}
				edits, err := moveTask(r.Context(), db, id, target, intoProject, time.Now())
				switch {
				case errors.Is(err, errMoveSubtask), errors.Is(err, errMoveTarget), errors.Is(err, errMoveChildren), errors.Is(err, errMoveCycle):
					apiError(w, 400, err.Error())
				case errors.Is(err, sql.ErrNoRows):
					apiError(w, 404, "move target not found")
				case err != nil:
					apiError(w, 500, "could not move task")
				default:
					if len(edits) != 0 {
						pushEdit(actor, edits)
					}
					apiJSON(w, 200, map[string]bool{"ok": true})
				}
			case "complete", "wontDo", "reopen", "undoClose":
				var id string
				if json.Unmarshal(fields["id"], &id) != nil || id == "" || len(id) > 200 {
					apiError(w, 400, errInvalidTaskID.Error())
					return
				}
				task, edits, err := changeTaskCompletion(r.Context(), db, id, op, requestTime(r))
				switch {
				case errors.Is(err, sql.ErrNoRows):
					apiError(w, 404, "task "+id)
				case errors.Is(err, errOccurrenceUndo):
					apiError(w, 400, err.Error())
				case err != nil:
					apiError(w, 500, "could not update completion")
				default:
					if len(edits) != 0 {
						pushEdit(actor, edits)
					}
					if op == "reopen" || op == "undoClose" {
						apiJSON(w, 200, map[string]bool{"ok": true})
					} else {
						apiJSON(w, 200, task)
					}
				}
			case "undo":
				changed := 0
				if len(stack) != 0 {
					moved, err := undoTaskEdits(r.Context(), db, stack[len(stack)-1], time.Now())
					if err != nil {
						apiError(w, 500, "could not undo task edit")
						return
					}
					history[actor] = slices.Delete(stack, len(stack)-1, len(stack))
					if moved != nil {
						changed = 1
						for _, actions := range history {
							for _, steps := range actions {
								for i := range steps {
									step := &steps[i]
									if stamp := moved[[3]string{step.id, step.field, step.written}]; stamp != "" {
										step.written = stamp
									}
								}
							}
						}
					}
				}
				apiJSON(w, 200, map[string]int{"changed": changed})
			default:
				apiError(w, 501, "operation is not available in the Go server")
			}
		case r.Method == http.MethodGet && r.URL.Path == "/api/tokens":
			if tokens == nil {
				apiError(w, 503, "token store unavailable")
				return
			}
			apiJSON(w, 200, tokens.all())
		case r.Method == http.MethodPost && r.URL.Path == "/api/tokens":
			if tokens == nil {
				apiError(w, 503, "token store unavailable")
				return
			}
			args, ok := tokenArgs(w, r)
			if !ok {
				return
			}
			// The body could take time. Check the session again under the
			// same lock that holds the write, so a login that ended while the
			// body arrived cannot issue a token.
			mu.Lock()
			if status, message := checkLive(callerToken, cookie, tokenWrite); status != 0 {
				mu.Unlock()
				apiError(w, status, message)
				return
			}
			made, err := tokens.create(args)
			mu.Unlock()
			if err != nil {
				tokenStoreReply(w, err)
				return
			}
			apiJSON(w, 200, made)
		case r.Method == http.MethodPost && r.URL.Path == "/api/tokens/revoke":
			if tokens == nil {
				apiError(w, 503, "token store unavailable")
				return
			}
			args, ok := tokenArgs(w, r)
			if !ok {
				return
			}
			var id string
			if decoded, ok := tokenString(args["id"]); ok {
				id = decoded
			}
			// R150: take the same lock an upload holds across its final
			// revalidation and COMMIT, so a revocation cannot land between
			// them: either the upload commits first and the token is then
			// revoked, or the revocation lands first and the upload is
			// turned away at the boundary. The session is checked under that
			// lock too, and the revoked token's undo history is released
			// there, where the history map is owned.
			mu.Lock()
			if status, message := checkLive(callerToken, cookie, tokenWrite); status != 0 {
				mu.Unlock()
				apiError(w, status, message)
				return
			}
			known, err := tokens.revoke(id)
			if err == nil && known {
				delete(history, "token:"+id)
			}
			mu.Unlock()
			if err != nil {
				tokenStoreReply(w, err)
				return
			}
			apiJSON(w, 200, map[string]any{"ok": true, "known": known})
		case r.Method == http.MethodPost && r.URL.Path == "/api/logout":
			mu.Lock()
			delete(sessions, cookie.Value)
			delete(history, cookie.Value)
			mu.Unlock()
			apiJSON(w, 200, map[string]bool{"ok": true})
		default:
			apiError(w, 404, "not found")
		}
	})
	return routes
}
