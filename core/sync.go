package core

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"time"

	"github.com/juev/lists/core/internal/folder"
	"github.com/juev/lists/core/internal/store"
	"github.com/juev/lists/core/internal/webdav"
)

type SyncReport = store.ExchangeReport

// SyncFolder runs one register and attachment pass over an existing vault.
func SyncFolder(ctx context.Context, db *sql.DB, local *os.Root, path, passphrase string, now time.Time) (SyncReport, error) {
	var report SyncReport
	passErr := func() error {
		root, err := os.OpenRoot(path)
		if err != nil {
			return err
		}
		defer root.Close()
		remote := folder.Store{Root: root}
		if passphrase != "" {
			if report, err = store.ExchangeSealedRegisters(ctx, db, remote, passphrase, now); err != nil {
				return err
			}
			_, err = store.ExchangeSealedFolderAttachments(ctx, db, local, remote, passphrase)
			return err
		}
		if report, err = store.ExchangeRegisters(ctx, db, remote, now); err != nil {
			return err
		}
		_, err = store.ExchangeFolderAttachments(ctx, db, local, remote)
		return err
	}()
	return report, saveSyncResult(ctx, db, now, "folder synchronization failed", passErr)
}

// SyncWebDAV runs one register and attachment pass over an existing vault.
func SyncWebDAV(ctx context.Context, db *sql.DB, local *os.Root, address, user, password, passphrase string, now time.Time) (SyncReport, error) {
	pass, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	var report SyncReport
	passErr := func() error {
		remote, err := webdav.Open(pass, address, user, password)
		if err != nil {
			return err
		}
		if passphrase != "" {
			if report, err = store.ExchangeSealedRegisters(pass, db, remote, passphrase, now); err != nil {
				return err
			}
			_, err = store.ExchangeSealedWebDAVAttachments(pass, db, local, remote, passphrase)
			return err
		}
		if report, err = store.ExchangeRegisters(pass, db, remote, now); err != nil {
			return err
		}
		_, err = store.ExchangeWebDAVAttachments(pass, db, local, remote)
		return err
	}()
	return report, saveSyncResult(ctx, db, now, "WebDAV synchronization failed", passErr)
}

// SyncCalDAV runs one exchange and records its result for the local overview.
func SyncCalDAV(ctx context.Context, db *sql.DB, local *os.Root, address, user, password string, now time.Time) (SyncReport, error) {
	pass, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	report, err := store.ExchangeCalDAV(pass, db, local, address, user, password, now)
	return report, saveSyncResult(ctx, db, now, "CalDAV synchronization failed", err)
}

func saveSyncResult(ctx context.Context, db *sql.DB, now time.Time, message string, passErr error) error {
	if passErr != nil {
		_, err := db.ExecContext(ctx, `INSERT INTO meta(key,value) VALUES ('sync_error',?)
			ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE value!=excluded.value`, message)
		return errors.Join(passErr, err)
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `INSERT INTO meta(key,value) VALUES ('sync_ok',?)
		ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE value!=excluded.value`, now.Format("2006-01-02T15:04")); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM meta WHERE key='sync_error'`); err != nil {
		return err
	}
	return tx.Commit()
}
