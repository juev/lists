package main

// API tokens for scripts and automation: R150–R152 in docs/specs/product.md.
// This file is the whole token contract for the standalone Go server: the
// browser lists, creates and revokes tokens, a created token is shown once,
// and a request may authenticate with it instead of a cookie. Only the
// SHA-256 of a token reaches api-tokens.json, together with its name, scope,
// creation minute and minute of last use; the file is replaced atomically and
// is readable by its owner only.
//
// The Go server is the sole writer of api-tokens.json after the sequential
// cutover: the Rust server is stopped before this one starts, and no other
// process writes the file. All reads and writes of the registry therefore go
// through one mutex here, which serialises creation, revocation and the
// minute-of-use update. There is deliberately no cross-process adoption or
// merge: a token revoked through the interface is removed from the in-memory
// list under the same lock before the request that revoked it returns, so no
// later request can still accept it.

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	apiTokenFile   = "api-tokens.json"
	apiTokenPrefix = "lists_"
	// R150: a list this long is not one person's scripts; it only bounds the file.
	maxAPITokens = 100
	maxTokenName = 100
	// R152: requests one token may make within apiTokenWindow.
	apiTokenLimit  = 600
	apiTokenWindow = time.Minute
)

type tokenScope int

const (
	tokenRead tokenScope = iota
	tokenWrite
)

func (s tokenScope) String() string {
	if s == tokenWrite {
		return "write"
	}
	return "read"
}

func parseTokenScope(text string) (tokenScope, bool) {
	switch text {
	case "read":
		return tokenRead, true
	case "write":
		return tokenWrite, true
	default:
		return tokenRead, false
	}
}

// apiToken is the stored form. Only the SHA-256 of the secret is kept, so a
// token that is found here still cannot be shown to anyone.
type apiToken struct {
	ID      string
	Name    string
	Scope   tokenScope
	Hash    string
	Created string
	Used    *string
}

type apiTokenJSON struct {
	ID      *string `json:"id"`
	Name    *string `json:"name"`
	Scope   *string `json:"scope"`
	Hash    *string `json:"hash"`
	Created *string `json:"created"`
	Used    *string `json:"used"`
}

func (t apiToken) stored() apiTokenJSON {
	return apiTokenJSON{
		ID:      &t.ID,
		Name:    &t.Name,
		Scope:   stringPtr(t.Scope.String()),
		Hash:    &t.Hash,
		Created: &t.Created,
		Used:    t.Used,
	}
}

// apiTokenShown is what the page sees: everything but the hash and the secret.
type apiTokenShown struct {
	ID      string  `json:"id"`
	Name    string  `json:"name"`
	Scope   string  `json:"scope"`
	Created string  `json:"created"`
	Used    *string `json:"used"`
}

func (t apiToken) shown() apiTokenShown {
	return apiTokenShown{ID: t.ID, Name: t.Name, Scope: t.Scope.String(), Created: t.Created, Used: t.Used}
}

func stringPtr(value string) *string { return &value }

// tokenError carries the HTTP status a token operation fails with, the way
// AppError distinguishes Invalid (400) from Storage (500) in the reference.
type tokenError struct {
	status  int
	message string
	detail  error
}

func (e *tokenError) Error() string { return e.message }

// Unwrap exposes the operator-facing detail to the boundary that logs it; the
// detail is never put in an HTTP response.
func (e *tokenError) Unwrap() error { return e.detail }

func invalidToken(message string) error {
	return &tokenError{status: http.StatusBadRequest, message: message}
}

// tokenFailure separates the public answer from the operator detail. A failed
// write names a data path, and a bad secret must never be echoed, so neither
// belongs in a response.
func tokenFailure(public string, detail error) error {
	return &tokenError{status: http.StatusInternalServerError, message: public, detail: detail}
}

func storageToken(err error) error {
	return tokenFailure("cannot save API tokens", err)
}

func tokenDetail(err error) error {
	var failure *tokenError
	if errors.As(err, &failure) && failure.detail != nil {
		return failure.detail
	}
	return err
}

// tokenCaller is the token a request carried and that was found valid.
type tokenCaller struct {
	ID    string
	Name  string
	Scope tokenScope
}

// tokenStore holds the live registry. list is the source of every
// authorisation decision and every write goes through mu, so a revocation is
// visible to the next request as soon as the revoke call returns.
type tokenStore struct {
	file string

	mu     sync.Mutex
	list   []apiToken
	recent map[string][]time.Time
}

// openAPITokens reads the existing api-tokens.json. A missing file is an empty
// list, as it is for the Rust server; unreadable or malformed JSON is an error
// and the standalone server refuses to start with it. The format is the one
// the Rust server writes, so tokens issued before the cutover stay valid.
func openAPITokens(dir string) (*tokenStore, error) {
	store := &tokenStore{recent: make(map[string][]time.Time)}
	if dir == "" {
		return store, nil
	}
	store.file = filepath.Join(dir, apiTokenFile)
	data, err := os.ReadFile(store.file)
	if errors.Is(err, os.ErrNotExist) {
		return store, nil
	}
	if err != nil {
		return nil, fmt.Errorf("cannot read %s: %w", store.file, err)
	}
	list, err := parseAPITokenDocument(data)
	if err != nil {
		return nil, fmt.Errorf("cannot read %s: %w", store.file, err)
	}
	store.list = list
	return store, nil
}

// parseAPITokenDocument filters each entry the way Tokens::open does: a token
// with an unexpected field type is skipped rather than making the whole file
// unusable, while invalid JSON — including malformed UTF-8 or an unpaired
// surrogate escape — is an error.
func parseAPITokenDocument(data []byte) ([]apiToken, error) {
	// The registry is untrusted input from disk: encoding/json replaces
	// invalid UTF-8 and unpaired surrogate escapes with U+FFFD and accepts the
	// result. Refuse such bytes before decoding, so a corrupt file can neither
	// become a live registry nor be written back with the corruption. A valid
	// surrogate pair and a literal U+FFFD are valid and are kept as they are.
	if !utf8.Valid(data) || !validJSONUnicode(data) {
		return nil, errors.New("token registry is not valid UTF-8 or contains an unpaired Unicode surrogate")
	}
	var document any
	if err := json.Unmarshal(data, &document); err != nil {
		return nil, err
	}
	object, ok := document.(map[string]any)
	if !ok {
		return nil, nil
	}
	entries, ok := object["tokens"].([]any)
	if !ok {
		return nil, nil
	}
	var list []apiToken
	for _, entry := range entries {
		fields, ok := entry.(map[string]any)
		if !ok {
			continue
		}
		id, okID := fields["id"].(string)
		name, okName := fields["name"].(string)
		hash, okHash := fields["hash"].(string)
		created, okCreated := fields["created"].(string)
		scopeText, okScope := fields["scope"].(string)
		scope, scopeKnown := parseTokenScope(scopeText)
		if !okID || !okName || !okHash || !okCreated || !okScope || !scopeKnown || len(hash) != 64 {
			continue
		}
		token := apiToken{ID: id, Name: name, Scope: scope, Hash: hash, Created: created}
		if used, ok := fields["used"].(string); ok {
			token.Used = &used
		}
		list = append(list, token)
	}
	return list, nil
}

func digestSecret(secret string) string {
	sum := sha256.Sum256([]byte(secret))
	return hex.EncodeToString(sum[:])
}

// newTokenSecret returns 256 random bits, the strength R152 gives a token.
// The prefix only lets the server recognise a token before hashing it; it adds
// no entropy. The 64 hex digits are the bytes exactly as crypto/rand produced
// them, with no UUID version or variant bits overwriting any of them.
func newTokenSecret() (string, error) {
	var bits [32]byte
	if _, err := rand.Read(bits[:]); err != nil {
		return "", err
	}
	return apiTokenPrefix + hex.EncodeToString(bits[:]), nil
}

func minuteNow() string {
	return time.Now().UTC().Format("2006-01-02T15:04")
}

// newUUID returns 128 random bits with the version and variant of a v4 UUID,
// in lower-case hex without dashes, as uuid.simple() does in the reference.
func newUUID() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	return hex.EncodeToString(b[:]), nil
}

// uuidWithDashes turns the 32 hex digits of newUUID into the id form the
// reference stores.
func uuidWithDashes(plain string) string {
	return plain[0:8] + "-" + plain[8:12] + "-" + plain[12:16] + "-" + plain[16:20] + "-" + plain[20:32]
}

// create makes a new token. R150: the answer carries the token itself, which
// is never shown again, and only its SHA-256 is stored.
func (s *tokenStore) create(fields map[string]json.RawMessage) (map[string]any, error) {
	var name string
	if decoded, ok := tokenString(fields["name"]); ok {
		name = decoded
	}
	name = strings.TrimSpace(name)
	if name == "" || utf8.RuneCountInString(name) > maxTokenName || strings.ContainsFunc(name, unicode.IsControl) {
		return nil, invalidToken("a token needs a name of at most 100 characters")
	}
	var scopeText string
	if decoded, ok := tokenString(fields["scope"]); ok {
		scopeText = decoded
	}
	scope, ok := parseTokenScope(scopeText)
	if !ok {
		return nil, invalidToken("the scope is read or write")
	}
	id, err := newUUID()
	if err != nil {
		return nil, tokenFailure("cannot create a token", fmt.Errorf("identifier: %w", err))
	}
	secret, err := newTokenSecret()
	if err != nil {
		return nil, tokenFailure("cannot create a token", fmt.Errorf("secret: %w", err))
	}
	token := apiToken{
		ID:      uuidWithDashes(id),
		Name:    name,
		Scope:   scope,
		Hash:    digestSecret(secret),
		Created: minuteNow(),
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.list) >= maxAPITokens {
		return nil, invalidToken("too many tokens; revoke some first")
	}
	next := make([]apiToken, len(s.list)+1)
	copy(next, s.list)
	next[len(s.list)] = token
	if err := s.saveLocked(next); err != nil {
		return nil, err
	}
	s.list = next
	shown := token.shown()
	return map[string]any{
		"id":      shown.ID,
		"name":    shown.Name,
		"scope":   shown.Scope,
		"created": shown.Created,
		"used":    shown.Used,
		"token":   secret,
	}, nil
}

// all is the list the page shows. It never includes the hash or the secret.
func (s *tokenStore) all() []apiTokenShown {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]apiTokenShown, len(s.list))
	for i := range s.list {
		out[i] = s.list[i].shown()
	}
	return out
}

// revoke removes a token. R150: it returns true when there was such a token,
// and the removal is committed to disk before the call returns, so the token
// stops working at once and stays revoked after a restart.
func (s *tokenStore) revoke(id string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	next := make([]apiToken, 0, len(s.list))
	found := false
	for _, token := range s.list {
		if token.ID == id {
			found = true
			continue
		}
		next = append(next, token)
	}
	if !found {
		return false, nil
	}
	if err := s.saveLocked(next); err != nil {
		return false, err
	}
	s.list = next
	delete(s.recent, id)
	return true, nil
}

// check returns the token the secret stands for, if any. A token without the
// prefix is not looked up at all, and the hashes are compared without
// revealing where a mismatch is. The minute of use is written through the same
// lock that serialises revocation, so the update cannot resurrect a token.
func (s *tokenStore) check(secret string) *tokenCaller {
	if !strings.HasPrefix(secret, apiTokenPrefix) {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	token := s.matchLocked(secret)
	if token == nil {
		return nil
	}
	s.noteUseLocked(token)
	return &tokenCaller{ID: token.ID, Name: token.Name, Scope: token.Scope}
}

// admit authorises secret and counts the request against the same live token
// under one hold of s.mu. A revocation therefore either happens before the
// lookup, when the token is already unknown, or after this accounting, when
// revoke removes the count together with the token; it cannot land between the
// two and leave a recent entry for a token that no longer exists. It returns
// the caller (nil when the allowance is exhausted), the wait before another
// request is allowed, and whether the secret named a live token at all.
func (s *tokenStore) admit(secret string) (caller *tokenCaller, wait time.Duration, live bool) {
	if !strings.HasPrefix(secret, apiTokenPrefix) {
		return nil, 0, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	token := s.matchLocked(secret)
	if token == nil {
		return nil, 0, false
	}
	s.noteUseLocked(token)
	if wait, allowed := s.allowLocked(token.ID, time.Now()); !allowed {
		return nil, wait, true
	}
	return &tokenCaller{ID: token.ID, Name: token.Name, Scope: token.Scope}, 0, true
}

// matchLocked returns the live token whose hash equals the digest of secret.
// The caller holds s.mu, so the token cannot be revoked between this lookup
// and whatever is done with the returned pointer while the lock is held.
func (s *tokenStore) matchLocked(secret string) *apiToken {
	hash := digestSecret(secret)
	for i := range s.list {
		if subtle.ConstantTimeCompare([]byte(s.list[i].Hash), []byte(hash)) == 1 {
			return &s.list[i]
		}
	}
	return nil
}

// noteUseLocked records the minute of last use in memory and tries to persist
// it. The caller holds s.mu.
func (s *tokenStore) noteUseLocked(token *apiToken) {
	now := minuteNow()
	if token.Used != nil && *token.Used == now {
		return
	}
	// Note the minute in memory even if the write is skipped: a failing disk
	// must not make every request retry the write.
	token.Used = &now
	if err := s.saveLocked(s.list); err != nil {
		log.Printf("lists-web: token use not persisted: %v", tokenDetail(err))
	}
}

// current returns the token with this id and the scope the live registry gives
// it. It is used at the upload publication boundary so that a token removed or
// narrowed to read while the body was arriving cannot commit an attachment.
func (s *tokenStore) current(id string) (tokenCaller, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.list {
		if s.list[i].ID == id {
			return tokenCaller{ID: s.list[i].ID, Name: s.list[i].Name, Scope: s.list[i].Scope}, true
		}
	}
	return tokenCaller{}, false
}

// allowLocked counts a request of the token. It returns how long the token is
// still refused when the allowance is exhausted. The caller holds s.mu and
// has already established that the token is live, so this entry belongs to a
// token that revoke will remove together with its count.
func (s *tokenStore) allowLocked(id string, now time.Time) (time.Duration, bool) {
	times := s.recent[id]
	for len(times) != 0 && now.Sub(times[0]) >= apiTokenWindow {
		times = times[1:]
	}
	if len(times) >= apiTokenLimit {
		wait := apiTokenWindow - now.Sub(times[0])
		if wait < 0 {
			wait = 0
		}
		s.recent[id] = times
		return wait, false
	}
	s.recent[id] = append(times, now)
	return 0, true
}

// saveLocked replaces api-tokens.json with list. The new file is written under
// a temporary name with mode 0600, flushed, and renamed over the old file, so
// a reader never sees a partial document and a failure leaves the previous
// registry in place. The caller holds s.mu.
func (s *tokenStore) saveLocked(list []apiToken) error {
	if s.file == "" {
		return nil
	}
	stored := make([]apiTokenJSON, len(list))
	for i := range list {
		stored[i] = list[i].stored()
	}
	data, err := json.Marshal(map[string]any{"tokens": stored})
	if err != nil {
		return storageToken(fmt.Errorf("cannot write %s: %w", s.file, err))
	}
	tmp := s.file + ".tmp"
	_ = os.Remove(tmp)
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return storageToken(fmt.Errorf("cannot write %s: %w", s.file, err))
	}
	cleanup := func() { _ = os.Remove(tmp) }
	// The create mode is filtered by the umask; set it again so the registry
	// is exactly owner-only whatever the umask is.
	if err := f.Chmod(0o600); err != nil {
		_ = f.Close()
		cleanup()
		return storageToken(fmt.Errorf("cannot write %s: %w", s.file, err))
	}
	_, err = f.Write(data)
	if err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		cleanup()
		return storageToken(fmt.Errorf("cannot write %s: %w", s.file, err))
	}
	if err := os.Rename(tmp, s.file); err != nil {
		cleanup()
		return storageToken(fmt.Errorf("cannot write %s: %w", s.file, err))
	}
	return nil
}
