package store

import (
	"context"
	"database/sql"
	_ "embed"
	"errors"
	"io/fs"
	"net/url"
	"os"
	"path/filepath"
	"time"
)

//go:embed schema_base.sql
var baseSchema string

//go:embed schema_derived.sql
var derivedSchema string

// Initialize creates a private, empty Lists v2 database without replacing a store.
func Initialize(ctx context.Context, dir string, now time.Time) error {
	dir, err := filepath.Abs(dir)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return err
	}
	defer root.Close()
	if info, err := root.Stat("."); err != nil {
		return err
	} else if info.Mode().Perm()&0077 != 0 {
		return errors.New("Lists directory must be private")
	}
	if _, err := root.Lstat("lists.sqlite"); err == nil {
		return errors.New("Lists database already exists")
	} else if !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	if err := root.Mkdir("blobs", 0700); err != nil && !errors.Is(err, fs.ErrExist) {
		return err
	}
	if info, err := root.Lstat("blobs"); err != nil {
		return err
	} else if !info.IsDir() || info.Mode().Perm()&0077 != 0 {
		return errors.New("Lists blob directory must be private")
	}
	work, err := os.MkdirTemp(dir, ".lists-init-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(work)
	path := filepath.Join(work, "lists.sqlite")
	f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if err := initializeDB(ctx, path, now); err != nil {
		return err
	}
	f, err = os.OpenFile(path, os.O_RDWR, 0)
	if err != nil {
		return err
	}
	if err := errors.Join(f.Sync(), f.Close()); err != nil {
		return err
	}
	if err := os.Link(path, filepath.Join(dir, "lists.sqlite")); err != nil {
		return err
	}
	parent, err := root.Open(".")
	if err != nil {
		return err
	}
	return errors.Join(parent.Sync(), parent.Close())
}

func initializeDB(ctx context.Context, path string, now time.Time) (err error) {
	uri := url.URL{Scheme: "file", Path: path, RawQuery: "mode=rw"}
	db, err := sql.Open("sqlite3", uri.String())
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
	for _, schema := range []string{baseSchema, derivedSchema} {
		if _, err := tx.ExecContext(ctx, schema); err != nil {
			return err
		}
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO lists(id) VALUES ('inbox')`); err != nil {
		return err
	}
	device := newTaskID(now)
	if _, err := tx.ExecContext(ctx, `INSERT INTO meta(key,value) VALUES ('schema_version','2'),('derived_version','5'),('device',?)`, device[len(device)-12:]); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	var busy, inLog, checkpointed int
	if err := db.QueryRowContext(ctx, `PRAGMA wal_checkpoint(TRUNCATE)`).Scan(&busy, &inLog, &checkpointed); err != nil {
		return err
	}
	if busy != 0 || inLog != checkpointed {
		return errors.New("could not checkpoint initial SQLite database")
	}
	return nil
}
