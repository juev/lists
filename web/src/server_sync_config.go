package main

import (
	"context"
	"database/sql"
	json "encoding/json/v2"
	"errors"
	"net/url"
	"os"
	"strings"

	"github.com/juev/lists/web/internal/ntfy"
	"github.com/juev/lists/web/internal/webdav"
)

type webSyncConfig struct {
	storedSyncConfig
	password, passphrase string
	ntfy                 *ntfy.Client
}

func parseWebSyncConfig(getenv func(string) string) (webSyncConfig, error) {
	config := webSyncConfig{
		storedSyncConfig: storedSyncConfig{
			Kind: getenv("LISTS_SYNC"),
			Path: getenv("LISTS_SYNC_PATH"),
			URL:  getenv("LISTS_SYNC_URL"),
			User: getenv("LISTS_SYNC_USER"),
		},
		password:   getenv("LISTS_SYNC_PASSWORD"),
		passphrase: getenv("LISTS_SYNC_PASSPHRASE"),
	}
	switch config.Kind {
	case "", "off":
		return webSyncConfig{storedSyncConfig: storedSyncConfig{Kind: config.Kind}}, nil
	case "folder":
		if config.Path == "" || strings.ContainsRune(config.Path, 0) {
			return webSyncConfig{}, errors.New("set LISTS_SYNC_PATH to the configured sync folder")
		}
	case "webdav", "caldav":
		if err := config.validateAddress(); err != nil {
			return webSyncConfig{}, err
		}
	default:
		return webSyncConfig{}, errors.New("LISTS_SYNC must be webdav, caldav, folder or off")
	}
	client, err := ntfy.New(getenv("LISTS_PUSH_SERVER"), getenv("LISTS_PUSH_TOKEN"))
	if err != nil {
		return webSyncConfig{}, err
	}
	config.ntfy = client
	return config, nil
}

func (c webSyncConfig) validateAddress() error {
	if c.Kind == "webdav" {
		_, err := webdav.Open(context.Background(), c.URL, "", "")
		return err
	}
	base, err := url.Parse(strings.TrimSpace(c.URL))
	if err != nil || base.Hostname() == "" || (base.Scheme != "http" && base.Scheme != "https") ||
		base.User != nil || base.Opaque != "" || base.RawQuery != "" || base.ForceQuery || base.Fragment != "" {
		return errors.New("expected a CalDAV HTTP(S) URL without credentials, query or fragment")
	}
	return nil
}

// prepare preserves the Rust checkpoints when sync is disabled or the target
// matches. A new target can only be configured for an unbound CalDAV store.
func (c webSyncConfig) prepare(ctx context.Context, db *sql.DB) error {
	if c.Kind == "" || c.Kind == "off" {
		return nil
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := writeClock(ctx, tx); err != nil {
		return err
	}
	var raw string
	if err := tx.QueryRowContext(ctx, `SELECT value FROM meta WHERE key='sync'`).Scan(&raw); err != nil {
		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if c.Kind != "caldav" {
			return errors.New("folder and WebDAV sync require a store already synced by Rust")
		}
		return c.initializeCalDAV(ctx, tx)
	}

	// Rust requires the fields of the stored variant, even when the user is empty.
	var stored struct {
		Kind string  `json:"kind"`
		Path *string `json:"path"`
		URL  *string `json:"url"`
		User *string `json:"user"`
	}
	invalid := errors.New("invalid database sync configuration")
	different := errors.New("environment sync configuration does not match the database")
	if err := json.Unmarshal([]byte(raw), &stored); err != nil {
		return invalid
	}
	if c.Kind != stored.Kind {
		return different
	}
	switch c.Kind {
	case "folder":
		if stored.Path == nil || *stored.Path == "" {
			return invalid
		}
		folder, err := os.OpenRoot(c.Path)
		if err != nil {
			return errors.New("cannot open the configured sync folder")
		}
		defer folder.Close()
		if same, err := folderBindingMatch(folder)(storedSyncConfig{Path: *stored.Path}); err != nil || !same {
			return different
		}
	case "webdav", "caldav":
		if stored.URL == nil || stored.User == nil {
			return invalid
		}
		if c.Kind == "webdav" {
			remote, err := webdav.Open(ctx, c.URL, c.User, "")
			if err != nil || !remote.Matches(*stored.URL, *stored.User) {
				return different
			}
		} else if normalizeCalDAVAddress(c.URL) != normalizeCalDAVAddress(*stored.URL) || c.User != *stored.User {
			return different
		}
	default:
		return invalid
	}
	return nil
}

func (c webSyncConfig) initializeCalDAV(ctx context.Context, tx *sql.Tx) error {
	if err := c.validateAddress(); err != nil {
		return err
	}
	var hasCheckpoint bool
	if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM caldav_calendars)
		OR EXISTS(SELECT 1 FROM caldav_items)
		OR EXISTS(SELECT 1 FROM peers) OR EXISTS(SELECT 1 FROM outbox)
		OR EXISTS(SELECT 1 FROM meta WHERE key IN ('caldav_home','caldav_filters_sent','sealed_vault','replace_remote',
				'clear_files','force_snapshot','sync_ok','sync_error')
			OR (key='own_seq' AND value<>'0') OR key GLOB 'go_*_vault'
			OR key GLOB ? OR key GLOB ?)`, calDAVReadKeyPrefix+"*", calDAVMovePrefix+"*").Scan(&hasCheckpoint); err != nil {
		return err
	}
	if hasCheckpoint {
		return errors.New("cannot configure CalDAV while the database has existing sync checkpoints")
	}
	// Store only the Rust enum. Password and passphrase stay in the runtime config.
	raw, err := json.Marshal(map[string]string{"kind": c.Kind, "url": c.URL, "user": c.User})
	if err != nil {
		return errors.New("invalid CalDAV configuration")
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO meta(key,value) VALUES ('sync',?)`, string(raw)); err != nil {
		return err
	}
	return tx.Commit()
}
