package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"database/sql"
	"errors"
	"io/fs"
	"strconv"
	"strings"
	"time"

	"github.com/juev/lists/web/internal/store"
	"github.com/juev/lists/web/internal/syncwire"
)

func compactRegisters(ctx context.Context, db *sql.DB, remote syncFiles, checkVault func() error, device string, now time.Time) error {
	tx, err := db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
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
	logs, err := compactionFiles(remote, "lists/log", ".jsonl", device, seq)
	if err != nil || (logBytes <= snapBytes && len(logs) <= 256) {
		return err
	}
	batch, err := store.SnapshotBatch(ctx, tx, device, seq)
	if err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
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
	if err := remote.Put("lists/snap/"+name, body.Bytes(), true, checkVault); err != nil {
		return err
	}
	marker := strings.TrimSuffix(name, ".jsonl") + ".snap"
	if err := remote.Put("lists/log/"+marker, nil, false, checkVault); err != nil {
		return err
	}
	// Both objects must survive a restart before any logs are removed.
	if err := remote.SyncDir("lists"); err != nil {
		return err
	}
	stored, err := remote.Get("lists/snap/"+name, int64(body.Len()))
	if err != nil {
		return err
	}
	if !bytes.Equal(stored, body.Bytes()) {
		return errors.New("snapshot changed before compaction")
	}
	oldMarks, err := compactionFiles(remote, "lists/log", ".snap", device, seq-1)
	if err != nil {
		return err
	}
	oldSnaps, err := compactionFiles(remote, "lists/snap", ".jsonl", device, seq-1)
	if err != nil {
		return err
	}
	for _, name := range append(append(logs, oldMarks...), oldSnaps...) {
		if err := checkVault(); err != nil {
			return err
		}
		if err := remote.Remove(name); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
	}
	for _, dir := range []string{"lists/log", "lists/snap"} {
		if err := remote.SyncDir(dir); err != nil {
			return err
		}
	}
	// New local edits may have arrived after the snapshot. Their dirty fields
	// will be sent under a later sequence; only reset accounting for this one.
	_, err = db.ExecContext(ctx, `INSERT INTO meta(key,value)
		SELECT key, value FROM (SELECT 'log_bytes' AS key,'0' AS value UNION ALL SELECT 'snap_bytes',?)
		WHERE (SELECT value FROM meta WHERE key='own_seq')=?
		AND (SELECT value FROM meta WHERE key='device')=?
		AND coalesce((SELECT value FROM meta WHERE key='log_bytes'),'0')=?
		ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
		strconv.Itoa(body.Len()), strconv.FormatUint(seq, 10), device, strconv.FormatUint(logBytes, 10))
	return err
}

func compactionFiles(remote syncFiles, dir, suffix, device string, through uint64) ([]string, error) {
	names, err := remote.List(dir)
	if err != nil {
		return nil, err
	}
	var paths []string
	for _, name := range names {
		stem, ok := strings.CutSuffix(name, suffix)
		if !ok {
			continue
		}
		peer, seq, ok := parseFolderBatchName(stem + ".jsonl")
		if ok && peer == device && seq <= through {
			paths = append(paths, dir+"/"+name)
		}
	}
	return paths, nil
}
