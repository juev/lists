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

func prunePlainBlobs(ctx context.Context, db *sql.DB, local *os.Root, remote syncBlobFiles, now time.Time, checkBinding func() error) ([]error, error) {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var whole bool
	if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM meta WHERE key='blobs_whole')`).Scan(&whole); err != nil || !whole {
		return nil, err
	}
	clock, err := writeClock(ctx, tx)
	if err != nil {
		return nil, err
	}
	w := importWriter{registerProjector: registerProjector{ctx: ctx, tx: tx}}
	dropped, err := w.strings(`SELECT a.sha256 FROM attachments a JOIN fields f
		ON (f.kind='attachment' AND f.id=a.id AND f.field='deleted') OR (f.kind='task' AND f.id=a.task_id AND f.field='purged')
		WHERE a.sha256 NOT IN (` + neededSyncBlobs + `)
		GROUP BY a.sha256 HAVING coalesce(
			(SELECT g.stamp FROM fields g WHERE g.kind='blob' AND g.id=a.sha256 AND g.field='gone'),'')<=max(f.stamp)
		ORDER BY a.sha256`)
	if err != nil {
		return nil, err
	}
	needed, err := w.strings(neededSyncBlobs)
	if err != nil {
		return nil, err
	}
	keep := make(map[string]bool, len(needed))
	for _, digest := range needed {
		keep[digest] = true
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
		if err := remote.removeBlob("lists/blobs/" + digest[:2] + "/" + digest); err != nil {
			problems = append(problems, err)
			continue
		}
		if _, err := writeRegister(ctx, tx, &clock, now, "blob", digest, "gone", "true"); err != nil {
			return problems, err
		}
		if err := w.exec(`DELETE FROM blobs_uploaded WHERE sha256=?`, digest); err != nil {
			return problems, err
		}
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
