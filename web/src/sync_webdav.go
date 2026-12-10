package main

import (
	"context"
	"database/sql"
	"time"

	"github.com/juev/lists/web/internal/webdav"
)

// exchangePlainWebDAVRegisters continues a Rust store on its configured WebDAV vault.
func exchangePlainWebDAVRegisters(ctx context.Context, db *sql.DB, address, user, password string, now time.Time) (registerSyncReport, error) {
	remote, err := webdav.Open(ctx, address, user, password)
	if err != nil {
		return registerSyncReport{}, err
	}
	vault, err := openPlainSyncBinding(ctx, db, remote, "webdav", func(config storedSyncConfig) (bool, error) {
		return remote.Matches(config.URL, config.User), nil
	})
	if err != nil {
		return registerSyncReport{}, err
	}
	return exchangePlainRegisters(ctx, db, remote, vault, now)
}
