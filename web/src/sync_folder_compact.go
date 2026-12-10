package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"database/sql"
	"errors"
	"io/fs"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/juev/lists/web/internal/store"
	"github.com/juev/lists/web/internal/syncwire"
)

func compactPlainFolder(ctx context.Context, db *sql.DB, folder *os.Root, vault, device string, now time.Time) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var seq, logBytes, snapBytes uint64
	var pending bool
	if err := tx.QueryRowContext(ctx, `SELECT
		coalesce((SELECT value FROM meta WHERE key='own_seq'),'0'),
		coalesce((SELECT value FROM meta WHERE key='log_bytes'),'0'),
		coalesce((SELECT value FROM meta WHERE key='snap_bytes'),'16384'),
		EXISTS(SELECT 1 FROM outbox) OR EXISTS(SELECT 1 FROM fields WHERE dirty=1)`,
	).Scan(&seq, &logBytes, &snapBytes, &pending); err != nil {
		return err
	}
	if seq > syncwire.MaxSequence {
		return errors.New("invalid local snapshot sequence")
	}
	if seq == 0 || pending {
		return nil
	}
	logs, err := folderCompactionFiles(folder, "lists/log", ".jsonl", device, seq)
	if err != nil || (logBytes <= snapBytes && len(logs) <= 256) {
		return err
	}
	batch, err := store.SnapshotBatch(ctx, tx, device, seq)
	if err != nil {
		return err
	}
	raw, err := syncwire.Encode(batch)
	if err != nil {
		return err
	}
	var body bytes.Buffer
	compressed := gzip.NewWriter(&body)
	compressed.ModTime = now
	_, err = compressed.Write(raw)
	if err := errors.Join(err, compressed.Close()); err != nil {
		return err
	}
	name := folderBatchName(device, seq)
	if err := publishFolderFile(folder, vault, "lists/snap/"+name, body.Bytes(), true); err != nil {
		return err
	}
	marker := strings.TrimSuffix(name, ".jsonl") + ".snap"
	if err := publishFolderFile(folder, vault, "lists/log/"+marker, nil, false); err != nil {
		return err
	}
	// Both objects must survive a restart before any logs are removed.
	if err := syncFolderDirectory(folder, "lists"); err != nil {
		return err
	}
	stored, err := readFolderFile(folder, "lists/snap/"+name, int64(body.Len()))
	if err != nil {
		return err
	}
	if !bytes.Equal(stored, body.Bytes()) {
		return errors.New("folder snapshot changed before compaction")
	}
	oldMarks, err := folderCompactionFiles(folder, "lists/log", ".snap", device, seq-1)
	if err != nil {
		return err
	}
	oldSnaps, err := folderCompactionFiles(folder, "lists/snap", ".jsonl", device, seq-1)
	if err != nil {
		return err
	}
	for _, name := range append(append(logs, oldMarks...), oldSnaps...) {
		if err := verifyPlainFolderVault(folder, vault); err != nil {
			return err
		}
		if err := folder.Remove(name); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
	}
	for _, dir := range []string{"lists/log", "lists/snap"} {
		if err := syncFolderDirectory(folder, dir); err != nil {
			return err
		}
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO meta(key,value) VALUES ('log_bytes','0'),('snap_bytes',?)
		ON CONFLICT(key) DO UPDATE SET value=excluded.value`, strconv.Itoa(body.Len())); err != nil {
		return err
	}
	return tx.Commit()
}

func folderCompactionFiles(folder *os.Root, dir, suffix, device string, through uint64) ([]string, error) {
	entries, err := fs.ReadDir(folder.FS(), dir)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var paths []string
	for _, entry := range entries {
		stem, ok := strings.CutSuffix(entry.Name(), suffix)
		if !ok || !entry.Type().IsRegular() {
			continue
		}
		peer, seq, ok := parseFolderBatchName(stem + ".jsonl")
		if ok && peer == device && seq <= through {
			paths = append(paths, dir+"/"+entry.Name())
		}
	}
	return paths, nil
}
