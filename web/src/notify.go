package main

import (
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const pushFile = "web-push.json"
const pushKeyFile = "web-push-key"
const maxBrowsers = 100

type pushSettings struct {
	Leads   []uint  `json:"leads"`
	AllDay  *string `json:"allDay"`
	Summary *string `json:"summary"`
}

type pushBrowser struct {
	Endpoint string  `json:"endpoint"`
	P256DH   string  `json:"p256dh"`
	Auth     string  `json:"auth"`
	Zone     *string `json:"zone"`
	Offset   int     `json:"offset"`
	pushSettings
}

type pushRegistry struct {
	root     *os.Root
	key      *ecdh.PrivateKey
	client   *http.Client
	subject  string
	mu       sync.Mutex
	browsers []pushBrowser
	last     time.Time // Owned by the notification worker.
}

func openPush(root *os.Root) (*pushRegistry, error) {
	p := &pushRegistry{root: root, client: webPushClient, subject: "https://github.com/juev/lists"}
	body, err := readPrivateFile(root, pushFile, 1<<20)
	if err == nil {
		var saved struct{ Browsers []pushBrowser }
		if json.Unmarshal(body, &saved) != nil || saved.Browsers == nil || len(saved.Browsers) > maxBrowsers {
			return nil, errors.New("invalid Web Push subscription file")
		}
		seen := map[string]bool{}
		for _, b := range saved.Browsers {
			if b.validate() != nil || seen[b.Endpoint] {
				return nil, errors.New("invalid Web Push subscription record")
			}
			seen[b.Endpoint] = true
		}
		p.browsers = saved.Browsers
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	key, err := readPrivateFile(root, pushKeyFile, 128)
	switch {
	case errors.Is(err, os.ErrNotExist):
		p.key, err = ecdh.P256().GenerateKey(rand.Reader)
		if err == nil {
			err = replacePrivateFile(root, pushKeyFile, func(w io.Writer) error {
				_, err := io.WriteString(w, base64.RawURLEncoding.EncodeToString(p.key.Bytes()))
				return err
			})
		}
	case err == nil:
		raw, decodeErr := unbase64URL(strings.TrimSpace(string(key)))
		if decodeErr != nil {
			return nil, errors.New("invalid Web Push key file")
		}
		p.key, err = ecdh.P256().NewPrivateKey(raw)
	}
	return p, err
}

func unbase64URL(value string) ([]byte, error) {
	if strings.ContainsRune(value, '=') {
		return base64.URLEncoding.DecodeString(value)
	}
	return base64.RawURLEncoding.DecodeString(value)
}

func (b pushBrowser) validate() error {
	u, err := url.Parse(b.Endpoint)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || u.Fragment != "" || len(b.Endpoint) > 2048 {
		return errors.New("the endpoint must be an https:// address")
	}
	point, err := unbase64URL(b.P256DH)
	if err != nil || len(point) != 65 {
		return errors.New("keys.p256dh is not a P-256 public key")
	}
	if _, err := ecdh.P256().NewPublicKey(point); err != nil {
		return errors.New("keys.p256dh is not a P-256 public key")
	}
	auth, err := unbase64URL(b.Auth)
	if err != nil || len(auth) != 16 {
		return errors.New("keys.auth is not 16 bytes")
	}
	return nil
}

func (s *pushSettings) normalize() error {
	if s.Leads == nil || slices.ContainsFunc(s.Leads, func(n uint) bool { return n > 7*24*60 }) {
		return errors.New("settings.leads")
	}
	slices.Sort(s.Leads)
	s.Leads = slices.Compact(s.Leads)
	for _, at := range []**string{&s.AllDay, &s.Summary} {
		if *at == nil {
			continue
		}
		if **at == "" {
			*at = nil
			continue
		}
		clock, err := time.Parse("15:04", **at)
		if err != nil {
			return errors.New("invalid notification time")
		}
		value := clock.Format("15:04")
		*at = &value
	}
	return nil
}

func (p *pushRegistry) save(rows []pushBrowser) error {
	if err := replacePrivateFile(p.root, pushFile, func(w io.Writer) error {
		return json.NewEncoder(w).Encode(map[string][]pushBrowser{"browsers": rows})
	}); err != nil {
		return err
	}
	p.browsers = rows
	return nil
}

func (p *pushRegistry) manage(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		jsonReply(w, http.StatusOK, map[string]string{"key": base64.RawURLEncoding.EncodeToString(p.key.PublicKey().Bytes())})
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
	var args struct {
		Endpoint, Replaces string
		Keys               struct{ P256DH, Auth string }
		Zone               *string
		Offset             int
		Settings           *pushSettings
	}
	if !utf8.Valid(body) || json.Unmarshal(body, &args) != nil {
		authError(w, http.StatusBadRequest, "invalid notification request")
		return
	}
	if r.URL.Path == "/api/notifications/test" {
		p.testDelivery(w, r, args.Endpoint)
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	rows := slices.Clone(p.browsers)
	if r.URL.Path == "/api/notifications/unsubscribe" {
		rows = slices.DeleteFunc(rows, func(b pushBrowser) bool { return b.Endpoint == args.Endpoint })
		known := len(rows) != len(p.browsers)
		if known && p.save(rows) != nil {
			authError(w, http.StatusInternalServerError, "could not save push subscriptions")
			return
		}
		jsonReply(w, http.StatusOK, map[string]bool{"ok": true, "known": known})
		return
	}
	b := pushBrowser{Endpoint: args.Endpoint, P256DH: args.Keys.P256DH, Auth: args.Keys.Auth, Zone: args.Zone, Offset: args.Offset}
	if err := b.validate(); err != nil {
		authError(w, http.StatusBadRequest, "invalid: "+err.Error())
		return
	}
	if b.Offset > 840 || b.Offset < -840 {
		b.Offset = 0
	}
	if b.Zone != nil {
		if _, err := time.LoadLocation(*b.Zone); err != nil || len(*b.Zone) > 64 || *b.Zone == "" || *b.Zone == "Local" {
			b.Zone = nil
		}
	}
	allDay := "09:00"
	b.pushSettings = pushSettings{Leads: []uint{0}, AllDay: &allDay}
	if args.Replaces != "" && args.Replaces != b.Endpoint {
		if i := slices.IndexFunc(rows, func(row pushBrowser) bool { return row.Endpoint == args.Replaces }); i >= 0 {
			b.pushSettings = rows[i].pushSettings
			rows = slices.DeleteFunc(rows, func(row pushBrowser) bool { return row.Endpoint == args.Replaces || row.Endpoint == b.Endpoint })
		}
	}
	i := slices.IndexFunc(rows, func(row pushBrowser) bool { return row.Endpoint == b.Endpoint })
	if i >= 0 {
		b.pushSettings = rows[i].pushSettings
	} else if len(rows) >= maxBrowsers {
		authError(w, http.StatusBadRequest, "invalid: too many browsers")
		return
	}
	if args.Settings != nil {
		if err := args.Settings.normalize(); err != nil {
			authError(w, http.StatusBadRequest, "invalid: "+err.Error())
			return
		}
		b.pushSettings = *args.Settings
	}
	if i >= 0 {
		rows[i] = b
	} else {
		rows = append(rows, b)
	}
	if err := p.save(rows); err != nil {
		authError(w, http.StatusInternalServerError, "could not save push subscriptions")
		return
	}
	jsonReply(w, http.StatusOK, map[string]pushSettings{"settings": b.pushSettings})
}
