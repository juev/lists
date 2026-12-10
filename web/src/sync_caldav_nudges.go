package main

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"strings"
	"unicode/utf8"

	"github.com/juev/lists/web/internal/caldav"
)

func (s calDAVExchange) enqueueCalDAVNudges(inbox string, found []caldav.Calendar, pushed bool) {
	s.nudges.enqueue(pushed, func(ctx context.Context, pushed bool) {
		exchange := s
		exchange.ctx = ctx
		peers := exchange.reconcileCalDAVNudges(inbox, found)
		if pushed {
			exchange.nudges.notify(peers)
		}
	})
}

func (s calDAVExchange) reconcileCalDAVNudges(inbox string, found []caldav.Calendar) map[string]string {
	var raw, etag string
	for _, calendar := range found {
		if calendar.Href == inbox {
			raw = calendar.Push
			break
		}
	}
	scope := normalizeCalDAVAddress(s.address) + "\x00" + s.user + "\x00" + inbox
	key := fmt.Sprintf("caldav_push_rejected:%x", sha256.Sum256([]byte(scope)))
	device := s.nudges.device
	var peers map[string]string
	// Reconcile from discovery on every pass; a write always uses a fresh read of
	// the Inbox, and a precondition failure gets one retry with the latest table.
	for attempt := range 3 {
		current, valid := decodeCalDAVNudgeTable(raw)
		if !valid {
			// There may be peer rows in a format we don't understand.
			if attempt == 0 {
				_, _ = s.nudges.reconcile(s.ctx, nil)
			}
			return peers
		}
		own, present := current[device]
		delete(current, device)
		endpoint, err := s.nudges.reconcile(s.ctx, current)
		peers = current
		if err != nil || inbox == "" || device == "" || own == endpoint && present == (endpoint != "") {
			return peers
		}
		next := maps.Clone(peers)
		if endpoint != "" {
			next[device] = endpoint
		}
		data, err := json.Marshal(next)
		if err != nil {
			return peers
		}
		value := base64.StdEncoding.EncodeToString(data)
		digest := fmt.Sprintf("%x", sha256.Sum256([]byte(strings.TrimSpace(raw)+"\x00"+value)))
		var rejected string
		_ = s.db.QueryRowContext(s.ctx, `SELECT value FROM meta WHERE key=?`, key).Scan(&rejected)
		if rejected == digest {
			return peers
		}
		if attempt == 0 {
			raw, etag, err = caldav.ReadCalendarPush(s.ctx, s.address, s.user, s.password, inbox)
			if err != nil {
				return peers
			}
			continue
		}
		err = caldav.SetCalendarPush(s.ctx, s.address, s.user, s.password, inbox, etag, value)
		switch {
		case errors.Is(err, caldav.ErrConflict) && attempt == 1:
			raw, etag, err = caldav.ReadCalendarPush(s.ctx, s.address, s.user, s.password, inbox)
			if err == nil {
				continue
			}
		case errors.Is(err, caldav.ErrCalendarPushRejected):
			s.rememberRejectedCalDAVNudges(key, digest)
		case err == nil:
			after, _, err := caldav.ReadCalendarPush(s.ctx, s.address, s.user, s.password, inbox)
			if observed, valid := decodeCalDAVNudgeTable(after); err == nil && valid {
				afterOwn, afterPresent := observed[device]
				delete(observed, device)
				if afterOwn == own && afterPresent == present && maps.Equal(observed, peers) {
					// The server acknowledged the patch but returned the old value.
					s.rememberRejectedCalDAVNudges(key, digest)
				} else if rejected != "" {
					_, _ = s.db.ExecContext(s.ctx, `DELETE FROM meta WHERE key=?`, key)
				}
				peers = observed
			}
		}
		return peers
	}
	return peers
}

func (s calDAVExchange) rememberRejectedCalDAVNudges(key, digest string) {
	// Like Rust, avoid asking a server that drops custom properties to store
	// the same value again; the checkpoint doesn't contain nudge addresses.
	_, _ = s.db.ExecContext(s.ctx, `INSERT INTO meta(key,value) VALUES (?,?)
		ON CONFLICT(key) DO UPDATE SET value=excluded.value`, key, digest)
}

func decodeCalDAVNudgeTable(raw string) (map[string]string, bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return map[string]string{}, true
	}
	data, err := base64.StdEncoding.DecodeString(raw)
	if err != nil || !utf8.Valid(data) {
		return nil, false
	}
	var decoded map[string]*string
	if json.Unmarshal(data, &decoded) != nil || decoded == nil {
		return nil, false
	}
	table := make(map[string]string, len(decoded))
	for device, address := range decoded {
		if address == nil {
			return nil, false
		}
		table[device] = *address
	}
	return table, true
}
