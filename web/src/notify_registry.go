package main

import (
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"
	"sync"
	"time"
	_ "time/tzdata" // Use the browser's IANA zone in the scratch image as well.
	"unicode/utf8"
)

const (
	pushFile      = "web-push.json"
	pushKeyFile   = "web-push-key"
	maxBrowsers   = 100
	pushFileLimit = 4 << 20
)

var errInvalidSubscription = errors.New("invalid push subscription")

type pushSettings struct {
	Leads   []uint32 `json:"leads"`
	AllDay  *string  `json:"allDay"`
	Summary *string  `json:"summary"`
}

type pushBrowser struct {
	Endpoint string  `json:"endpoint"`
	P256DH   string  `json:"p256dh"`
	Auth     string  `json:"auth"`
	Zone     *string `json:"zone"`
	Offset   int64   `json:"offset"`
	pushSettings
}

type pushRegistry struct {
	root     *os.Root
	key      *ecdh.PrivateKey
	client   *http.Client
	subject  string
	mu       sync.Mutex
	browsers []pushBrowser
	lastTick time.Time // Only the notification worker reads or writes this cursor.
}

func openPushRegistry(root *os.Root) (*pushRegistry, error) {
	p := &pushRegistry{root: root, client: webPushClient, subject: pushSubject()}
	body, err := readPushFile(root, pushFile, pushFileLimit)
	if err == nil {
		var saved struct{ Browsers []map[string]json.RawMessage }
		if !utf8.Valid(body) || !validJSONUnicode(body) || json.Unmarshal(body, &saved) != nil ||
			saved.Browsers == nil || len(saved.Browsers) > maxBrowsers {
			return nil, errors.New("invalid Web Push subscription file")
		}
		seen := make(map[string]bool)
		for _, fields := range saved.Browsers {
			browser, err := readPushBrowser(fields, fields)
			if err != nil || seen[browser.Endpoint] {
				return nil, errors.New("invalid Web Push subscription record")
			}
			browser.pushSettings, err = readPushSettings(fields)
			if err != nil {
				return nil, errors.New("invalid Web Push subscription settings")
			}
			seen[browser.Endpoint] = true
			p.browsers = append(p.browsers, browser)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("read %s: %w", pushFile, err)
	}

	savedKey, err := readPushFile(root, pushKeyFile, 128)
	switch {
	case errors.Is(err, os.ErrNotExist):
		p.key, err = ecdh.P256().GenerateKey(rand.Reader)
		if err == nil {
			key := base64.RawURLEncoding.EncodeToString(p.key.Bytes())
			err = savePushFile(root, pushKeyFile, []byte(key))
		}
	case err == nil:
		raw, decodeErr := decodePushKey(string(savedKey))
		if decodeErr != nil {
			return nil, errors.New("invalid Web Push key file")
		}
		p.key, err = ecdh.P256().NewPrivateKey(raw)
	}
	if err != nil {
		return nil, fmt.Errorf("open %s: %w", pushKeyFile, err)
	}
	return p, nil
}

func readPushFile(root *os.Root, name string, limit int64) ([]byte, error) {
	file, err := openPinnedRegular(root, name)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return nil, err
	}
	if info.Mode().Perm()&0077 != 0 || info.Size() > limit {
		return nil, fmt.Errorf("expected a private file of at most %d bytes", limit)
	}
	data, err := io.ReadAll(io.LimitReader(file, limit+1))
	if int64(len(data)) > limit {
		return nil, fmt.Errorf("file exceeds %d bytes", limit)
	}
	return data, err
}

func savePushFile(root *os.Root, name string, data []byte) error {
	part := name + "-" + rand.Text() + ".tmp"
	file, err := root.OpenFile(part, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	defer root.Remove(part)
	err = file.Chmod(0600)
	if err == nil {
		_, err = file.Write(data)
	}
	if err == nil {
		err = file.Sync()
	}
	if err := errors.Join(err, file.Close()); err != nil {
		return err
	}
	return root.Rename(part, name)
}

func decodePushKey(value string) ([]byte, error) {
	if strings.ContainsRune(value, '=') {
		return base64.URLEncoding.DecodeString(value)
	}
	return base64.RawURLEncoding.DecodeString(value)
}

func (b pushBrowser) validate() error {
	u, err := url.Parse(b.Endpoint)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || u.Fragment != "" || len(b.Endpoint) > 2048 {
		return fmt.Errorf("%w: the endpoint must be an https:// address", errInvalidSubscription)
	}
	point, err := decodePushKey(b.P256DH)
	if err != nil || len(point) != 65 {
		return fmt.Errorf("%w: keys.p256dh is not a P-256 public key", errInvalidSubscription)
	}
	if _, err := ecdh.P256().NewPublicKey(point); err != nil {
		return fmt.Errorf("%w: keys.p256dh is not a P-256 public key", errInvalidSubscription)
	}
	auth, err := decodePushKey(b.Auth)
	if err != nil || len(auth) != 16 {
		return fmt.Errorf("%w: keys.auth is not 16 bytes", errInvalidSubscription)
	}
	return nil
}

func readPushSettings(fields map[string]json.RawMessage) (pushSettings, error) {
	var s pushSettings
	var leads []*uint32
	if json.Unmarshal(fields["leads"], &leads) != nil || leads == nil {
		return s, fmt.Errorf("%w: settings.leads", errInvalidSubscription)
	}
	s.Leads = make([]uint32, 0, len(leads))
	for _, lead := range leads {
		if lead == nil || *lead > 7*24*60 {
			return s, fmt.Errorf("%w: settings.leads", errInvalidSubscription)
		}
		s.Leads = append(s.Leads, *lead)
	}
	slices.Sort(s.Leads)
	s.Leads = slices.Compact(s.Leads)
	for _, clockSetting := range []struct {
		key string
		dst **string
	}{{"allDay", &s.AllDay}, {"summary", &s.Summary}} {
		key, dst := clockSetting.key, clockSetting.dst
		if raw := fields[key]; len(raw) != 0 && json.Unmarshal(raw, dst) != nil {
			return s, fmt.Errorf("%w: settings.%s", errInvalidSubscription, key)
		}
		if *dst != nil {
			if **dst == "" {
				*dst = nil
				continue
			}
			clock, err := time.Parse("15:04", **dst)
			if err != nil {
				return s, fmt.Errorf("%w: settings.%s", errInvalidSubscription, key)
			}
			value := clock.Format("15:04")
			*dst = &value
		}
	}
	return s, nil
}

func (p *pushRegistry) publicKey() string {
	return base64.RawURLEncoding.EncodeToString(p.key.PublicKey().Bytes())
}

func (p *pushRegistry) saveLocked(rows []pushBrowser) error {
	data, err := json.Marshal(map[string][]pushBrowser{"browsers": rows})
	if err != nil {
		return err
	}
	if len(data) > pushFileLimit {
		return fmt.Errorf("%w: too many stored settings", errInvalidSubscription)
	}
	if err := savePushFile(p.root, pushFile, data); err != nil {
		return err
	}
	p.browsers = rows
	return nil
}

func readPushBrowser(args, keys map[string]json.RawMessage) (pushBrowser, error) {
	endpoint, _ := tokenString(args["endpoint"])
	point, _ := tokenString(keys["p256dh"])
	auth, _ := tokenString(keys["auth"])
	browser := pushBrowser{Endpoint: endpoint, P256DH: point, Auth: auth}
	if err := browser.validate(); err != nil {
		return pushBrowser{}, err
	}
	var offset int64
	if err := json.Unmarshal(args["offset"], &offset); err == nil && offset >= -840 && offset <= 840 {
		browser.Offset = offset
	}
	if name, ok := tokenString(args["zone"]); ok && name != "" && name != "Local" && len(name) <= 64 {
		if _, err := time.LoadLocation(name); err == nil {
			browser.Zone = &name
		}
	}
	return browser, nil
}

func (p *pushRegistry) subscribe(args map[string]json.RawMessage) (pushSettings, error) {
	var keys map[string]json.RawMessage
	_ = json.Unmarshal(args["keys"], &keys)
	browser, err := readPushBrowser(args, keys)
	if err != nil {
		return pushSettings{}, err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	endpoint := browser.Endpoint
	rows := slices.Clone(p.browsers)
	allDay := "09:00"
	browser.pushSettings = pushSettings{Leads: []uint32{0}, AllDay: &allDay}
	replaces, _ := tokenString(args["replaces"])
	if replaces != "" && replaces != endpoint {
		if old := slices.IndexFunc(rows, func(row pushBrowser) bool { return row.Endpoint == replaces }); old >= 0 {
			browser.pushSettings = rows[old].pushSettings
			rows = slices.DeleteFunc(rows, func(row pushBrowser) bool { return row.Endpoint == replaces || row.Endpoint == endpoint })
		}
	}
	index := slices.IndexFunc(rows, func(row pushBrowser) bool { return row.Endpoint == endpoint })
	if index >= 0 {
		browser.pushSettings = rows[index].pushSettings
	} else if len(rows) >= maxBrowsers {
		return pushSettings{}, fmt.Errorf("%w: too many browsers", errInvalidSubscription)
	}
	if raw := args["settings"]; len(raw) != 0 && string(raw) != "null" {
		var fields map[string]json.RawMessage
		if json.Unmarshal(raw, &fields) != nil {
			return pushSettings{}, errInvalidSubscription
		}
		settings, err := readPushSettings(fields)
		if err != nil {
			return pushSettings{}, err
		}
		browser.pushSettings = settings
	}
	if index >= 0 {
		rows[index] = browser
	} else {
		rows = append(rows, browser)
	}
	return browser.pushSettings, p.saveLocked(rows)
}

func (p *pushRegistry) unsubscribe(endpoint string) (bool, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	rows := slices.DeleteFunc(slices.Clone(p.browsers), func(row pushBrowser) bool { return row.Endpoint == endpoint })
	if len(rows) == len(p.browsers) {
		return false, nil
	}
	return true, p.saveLocked(rows)
}
