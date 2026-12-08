package core

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"time"

	"github.com/juev/lists/core/internal/folder"
	"github.com/juev/lists/core/internal/store"
)

type SyncReport = store.ExchangeReport

// SyncFolder runs one register and attachment pass over an existing plaintext vault.
func SyncFolder(ctx context.Context, db *sql.DB, local *os.Root, path string, now time.Time) (SyncReport, error) {
	var report SyncReport
	passErr := func() error {
		root, err := os.OpenRoot(path)
		if err != nil {
			return err
		}
		defer root.Close()
		remote := folder.Store{Root: root}
		if report, err = store.ExchangeRegisters(ctx, db, remote, now); err != nil {
			return err
		}
		_, err = store.ExchangeFolderAttachments(ctx, db, local, remote)
		return err
	}()
	if passErr != nil {
		_, err := db.ExecContext(ctx, `INSERT INTO meta(key,value) VALUES ('sync_error','folder synchronization failed')
			ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE value!=excluded.value`)
		return report, errors.Join(passErr, err)
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return report, err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `INSERT INTO meta(key,value) VALUES ('sync_ok',?)
		ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE value!=excluded.value`, now.Format("2006-01-02T15:04")); err != nil {
		return report, err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM meta WHERE key='sync_error'`); err != nil {
		return report, err
	}
	return report, tx.Commit()
}
