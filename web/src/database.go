package main

import (
	"context"
	"crypto/rand"
	"database/sql"
	_ "embed"
	"encoding/hex"
	"errors"
	"net/url"
	"os"
	"path/filepath"

	_ "github.com/ncruces/go-sqlite3/driver"
)

//go:embed schema.sql
var initialSchema string

func openServerStore(ctx context.Context, dir string) (*sql.DB, error) {
	_, err := os.Lstat(filepath.Join(dir, "lists.sqlite"))
	if errors.Is(err, os.ErrNotExist) {
		if err := initializeStore(ctx, dir); err != nil {
			return nil, err
		}
	} else if err != nil {
		return nil, err
	}
	return openExistingStore(ctx, dir)
}

func openExistingStore(ctx context.Context, dir string) (*sql.DB, error) {
	path, err := filepath.Abs(filepath.Join(dir, "lists.sqlite"))
	if err != nil {
		return nil, err
	}
	params := url.Values{"mode": {"rw"}, "_txlock": {"immediate"}, "_pragma": {"busy_timeout(5000)", "synchronous(NORMAL)"}}
	dsn := url.URL{Scheme: "file", Path: path, RawQuery: params.Encode()}
	db, err := sql.Open("sqlite3", dsn.String())
	if err != nil {
		return nil, err
	}
	if err := db.PingContext(ctx); err != nil {
		db.Close()
		return nil, err
	}
	return db, nil
}

func initializeStore(ctx context.Context, dir string) error {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return err
	}
	defer root.Close()
	if err := root.Chmod(".", 0700); err != nil {
		return err
	}
	if err := root.Mkdir("blobs", 0700); err != nil && !errors.Is(err, os.ErrExist) {
		return err
	}
	blobs, err := root.Lstat("blobs")
	if err != nil {
		return err
	}
	if !blobs.IsDir() {
		return errors.New("the Lists blob directory is not a directory")
	}
	if err := root.Chmod("blobs", 0700); err != nil {
		return err
	}

	// Complete and checkpoint the database before making it visible at the
	// final path. A hard link publishes it without replacing an existing store.
	work, err := os.MkdirTemp(dir, ".lists-init-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(work)
	path := filepath.Join(work, "lists.sqlite")
	file, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	if err := initializeDatabase(ctx, work); err != nil {
		return err
	}
	file, err = os.OpenFile(path, os.O_RDWR, 0)
	if err != nil {
		return err
	}
	if err := errors.Join(file.Sync(), file.Close()); err != nil {
		return err
	}
	parent, err := root.Open(".")
	if err != nil {
		return err
	}
	defer parent.Close()
	if err := root.Link(filepath.Join(filepath.Base(work), "lists.sqlite"), "lists.sqlite"); err != nil {
		return err
	}
	return parent.Sync()
}

func initializeDatabase(ctx context.Context, dir string) (err error) {
	db, err := openExistingStore(ctx, dir)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, db.Close()) }()
	db.SetMaxOpenConns(1)
	var mode string
	if err := db.QueryRowContext(ctx, `PRAGMA journal_mode=WAL`).Scan(&mode); err != nil {
		return err
	}
	if mode != "wal" {
		return errors.New("could not enable SQLite WAL")
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, initialSchema); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO lists(id) VALUES ('inbox')`); err != nil {
		return err
	}
	var device [6]byte
	rand.Read(device[:])
	if _, err := tx.ExecContext(ctx, `INSERT INTO meta(key,value)
		VALUES ('schema_version','2'),('derived_version','5'),('device',?)`, hex.EncodeToString(device[:])); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	var busy, frames, checkpointed int
	if err := db.QueryRowContext(ctx, `PRAGMA wal_checkpoint(TRUNCATE)`).Scan(&busy, &frames, &checkpointed); err != nil {
		return err
	}
	if busy != 0 || frames != checkpointed {
		return errors.New("could not checkpoint initial SQLite database")
	}
	return nil
}
