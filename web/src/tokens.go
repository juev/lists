package main

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/juev/lists/core"
)

const tokenFile = "api-tokens.json"
const maxTokens = 100
const tokenMinute = "2006-01-02T15:04"

type tokenInfo struct {
	ID      string  `json:"id"`
	Name    string  `json:"name"`
	Scope   string  `json:"scope"`
	Created string  `json:"created"`
	Used    *string `json:"used"`
}

type storedToken struct {
	tokenInfo
	Hash string `json:"hash"`
}

type tokenRegistry struct {
	root    *os.Root
	mu      sync.Mutex
	rows    []storedToken
	callers map[string]*tokenUse
}

type tokenUse struct {
	times   []time.Time
	history *core.ActionHistory
}

func openTokens(root *os.Root) (*tokenRegistry, error) {
	t := &tokenRegistry{root: root, callers: map[string]*tokenUse{}}
	info, err := root.Lstat(tokenFile)
	if errors.Is(err, os.ErrNotExist) {
		return t, nil
	}
	if err != nil || !info.Mode().IsRegular() || info.Size() > 1<<20 || info.Mode().Perm()&0077 != 0 {
		return nil, errors.New("API token file must be private, regular and no larger than 1 MiB")
	}
	f, err := root.Open(tokenFile)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	var file struct{ Tokens []storedToken }
	body, err := io.ReadAll(io.LimitReader(f, 1<<20+1))
	if err != nil || len(body) > 1<<20 || json.Unmarshal(body, &file) != nil || file.Tokens == nil || len(file.Tokens) > maxTokens {
		return nil, errors.New("invalid API token file")
	}
	ids, hashes := map[string]bool{}, map[string]bool{}
	for _, row := range file.Tokens {
		if _, err := hex.DecodeString(row.Hash); err != nil || row.ID == "" || ids[row.ID] || len(row.Hash) != 64 || hashes[row.Hash] || (row.Scope != "read" && row.Scope != "write") {
			return nil, errors.New("invalid API token record")
		}
		ids[row.ID], hashes[row.Hash] = true, true
	}
	t.rows = file.Tokens
	return t, nil
}

// save uses the same file as Rust. Run only one server against that file at a time.
func (t *tokenRegistry) save(rows []storedToken) error {
	part := "api-tokens-" + rand.Text() + ".tmp"
	f, err := t.root.OpenFile(part, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	defer t.root.Remove(part)
	err = json.NewEncoder(f).Encode(map[string][]storedToken{"tokens": rows})
	if err == nil {
		err = f.Sync()
	}
	if err = errors.Join(err, f.Close()); err != nil {
		return err
	}
	if err := t.root.Rename(part, tokenFile); err != nil {
		return err
	}
	t.rows = rows
	return nil
}

func (t *tokenRegistry) manage(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		t.mu.Lock()
		rows := make([]tokenInfo, 0, len(t.rows))
		for _, row := range t.rows {
			rows = append(rows, row.tokenInfo)
		}
		t.mu.Unlock()
		jsonReply(w, http.StatusOK, rows)
		return
	}
	if r.Header.Values("X-Lists") == nil {
		authError(w, http.StatusBadRequest, "missing X-Lists header")
		return
	}
	body, ok := readRequestBody(w, r, 16<<10)
	if !ok {
		return
	}
	var args struct{ ID, Name, Scope string }
	if !utf8.Valid(body) || json.Unmarshal(body, &args) != nil {
		authError(w, http.StatusBadRequest, "invalid token request")
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if r.URL.Path == "/api/tokens/revoke" {
		rows := slices.DeleteFunc(slices.Clone(t.rows), func(row storedToken) bool { return row.ID == args.ID })
		known := len(rows) != len(t.rows)
		if known && t.save(rows) != nil {
			authError(w, http.StatusInternalServerError, "could not save API tokens")
			return
		}
		delete(t.callers, args.ID)
		jsonReply(w, http.StatusOK, map[string]bool{"ok": true, "known": known})
		return
	}
	name := strings.TrimSpace(args.Name)
	switch {
	case name == "" || utf8.RuneCountInString(name) > 100 || strings.ContainsFunc(name, unicode.IsControl):
		authError(w, http.StatusBadRequest, "invalid: a token needs a name of at most 100 characters")
		return
	case args.Scope != "read" && args.Scope != "write":
		authError(w, http.StatusBadRequest, "invalid: the scope is read or write")
		return
	case len(t.rows) >= maxTokens:
		authError(w, http.StatusBadRequest, "invalid: too many tokens; revoke some first")
		return
	}
	var id [16]byte
	var raw [32]byte
	rand.Read(id[:])
	rand.Read(raw[:])
	id[6], id[8] = id[6]&0x0f|0x40, id[8]&0x3f|0x80
	secret := "lists_" + hex.EncodeToString(raw[:])
	row := storedToken{
		tokenInfo: tokenInfo{ID: fmt.Sprintf("%x-%x-%x-%x-%x", id[:4], id[4:6], id[6:8], id[8:10], id[10:]), Name: name, Scope: args.Scope, Created: time.Now().UTC().Format(tokenMinute)},
		Hash:      tokenHash(secret),
	}
	if t.save(append(slices.Clone(t.rows), row)) != nil {
		authError(w, http.StatusInternalServerError, "could not save API tokens")
		return
	}
	jsonReply(w, http.StatusOK, struct {
		tokenInfo
		Token string `json:"token"`
	}{row.tokenInfo, secret})
}

func tokenHash(secret string) string {
	sum := sha256.Sum256([]byte(secret))
	return hex.EncodeToString(sum[:])
}

func (t *tokenRegistry) use(secret string, now time.Time, db *sql.DB) (tokenInfo, *core.ActionHistory, time.Duration) {
	if !strings.HasPrefix(secret, "lists_") || len(secret) != 70 {
		return tokenInfo{}, nil, 0
	}
	hash := tokenHash(secret)
	t.mu.Lock()
	defer t.mu.Unlock()
	for i, row := range t.rows {
		if subtle.ConstantTimeCompare([]byte(row.Hash), []byte(hash)) != 1 {
			continue
		}
		minute := now.UTC().Format(tokenMinute)
		if row.Used == nil || *row.Used != minute {
			rows := slices.Clone(t.rows)
			rows[i].Used = &minute
			if err := t.save(rows); err != nil {
				log.Print("could not save API token last-use time")
			}
		}
		caller := t.callers[row.ID]
		if caller == nil {
			caller = &tokenUse{}
			if row.Scope == "write" {
				caller.history = core.NewHistory(db)
			}
			t.callers[row.ID] = caller
		}
		caller.times = recentAttempts(caller.times, now)
		if len(caller.times) >= 600 {
			return row.tokenInfo, nil, loginWindow - now.Sub(caller.times[0])
		}
		caller.times = append(caller.times, now)
		return row.tokenInfo, caller.history, 0
	}
	return tokenInfo{}, nil, 0
}
