package main

import (
	"context"
	"database/sql"
	"errors"
	"io/fs"
	"os"
	"path"
	"time"

	"github.com/juev/lists/web/internal/store"
)

const syncBlobsWhole = `SELECT EXISTS(SELECT 1 FROM meta WHERE key='blobs_whole')`

const unneededSyncBlobs = `SELECT a.sha256 FROM attachments a JOIN fields f
	ON (f.kind='attachment' AND f.id=a.id AND f.field='deleted') OR (f.kind='task' AND f.id=a.task_id AND f.field='purged')
	WHERE (` + syncBlobsWhole + `)
	AND (? IS NULL OR a.sha256=?)
	AND a.sha256 NOT IN (` + neededSyncBlobs + `)
	GROUP BY a.sha256 HAVING coalesce(
		(SELECT g.stamp FROM fields g WHERE g.kind='blob' AND g.id=a.sha256 AND g.field='gone'),'')<=max(f.stamp)`

func pruneSyncBlobs(ctx context.Context, db *sql.DB, local *os.Root, remote syncBlobFiles, now time.Time, checkBinding func() error) ([]error, error) {
	read, err := db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer read.Rollback()
	var whole bool
	if err := read.QueryRowContext(ctx, syncBlobsWhole).Scan(&whole); err != nil || !whole {
		return nil, err
	}
	reader := importWriter{registerProjector: registerProjector{ctx: ctx, tx: read}}
	dropped, err := reader.strings(unneededSyncBlobs+` ORDER BY a.sha256`, nil, nil)
	if err != nil {
		return nil, err
	}
	if err := read.Commit(); err != nil {
		return nil, err
	}
	if err := checkBinding(); err != nil {
		return nil, err
	}
	var problems []error
	for _, digest := range dropped {
		if !store.ValidBlobDigest(digest) {
			continue
		}
		if err := checkBinding(); err != nil {
			return problems, err
		}
		remove, err := prepareSyncBlobRemoval(ctx, db, digest)
		if err != nil {
			return problems, err
		}
		if !remove {
			continue
		}
		if err := remote.removeBlob("lists/blobs/" + digest[:2] + "/" + digest); err != nil {
			problems = append(problems, err)
			continue
		}
		if err := recordSyncBlobRemoval(ctx, db, digest, now); err != nil {
			return problems, err
		}
	}
	return pruneLocalSyncBlobs(ctx, db, local, problems)
}

func prepareSyncBlobRemoval(ctx context.Context, db *sql.DB, digest string) (bool, error) {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return false, err
	}
	defer tx.Rollback()
	var remove bool
	if err := tx.QueryRowContext(ctx, `SELECT EXISTS (`+unneededSyncBlobs+`)`, digest, digest).Scan(&remove); err != nil || !remove {
		return false, err
	}
	// If a reference arrives while DELETE is in flight, the next attachment
	// pass will check the remote again, even if this process stops mid-delete.
	if _, err := tx.ExecContext(ctx, `DELETE FROM blobs_uploaded WHERE sha256=?`, digest); err != nil {
		return false, err
	}
	return true, tx.Commit()
}

func recordSyncBlobRemoval(ctx context.Context, db *sql.DB, digest string, now time.Time) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	clock, err := writeClock(ctx, tx)
	if err != nil {
		return err
	}
	if _, err := writeRegister(ctx, tx, &clock, now, "blob", digest, "gone", "true"); err != nil {
		return err
	}
	return tx.Commit()
}

func pruneLocalSyncBlobs(ctx context.Context, db *sql.DB, local *os.Root, problems []error) ([]error, error) {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return problems, err
	}
	defer tx.Rollback()
	var whole bool
	if err := tx.QueryRowContext(ctx, syncBlobsWhole).Scan(&whole); err != nil || !whole {
		return problems, err
	}
	// Attachment uploads share this lock. Read the current references before
	// removing any local files; the remote decision may already be stale.
	w := importWriter{registerProjector: registerProjector{ctx: ctx, tx: tx}}
	needed, err := w.strings(neededSyncBlobs)
	if err != nil {
		return problems, err
	}
	keep := make(map[string]bool, len(needed))
	for _, digest := range needed {
		keep[digest] = true
	}
	entries, err := fs.ReadDir(local.FS(), ".")
	if err != nil {
		return problems, err
	}
	for _, entry := range entries {
		digest := entry.Name()
		if store.ValidBlobDigest(digest) && !keep[digest] {
			if err := removeFolderBlob(local, digest); err != nil {
				problems = append(problems, err)
			}
		}
	}
	return problems, tx.Commit()
}

func removeFolderBlob(root *os.Root, name string) error {
	entry, err := root.Lstat(name)
	if errors.Is(err, fs.ErrNotExist) {
		err := syncFolderDirectory(root, path.Dir(name))
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		return err
	}
	if err != nil {
		return err
	}
	if !entry.Mode().IsRegular() {
		return fs.ErrInvalid
	}
	if err := root.Remove(name); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	return syncFolderDirectory(root, path.Dir(name))
}
