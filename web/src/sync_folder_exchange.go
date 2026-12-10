package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"slices"
	"time"
)

type folderSyncReport struct{ Pulled, Pushed int }

// exchangePlainFolderRegisters runs the field pass on an already configured
// Rust store. The caller serializes passes for the same database.
func exchangePlainFolderRegisters(ctx context.Context, db *sql.DB, folder *os.Root, now time.Time) (folderSyncReport, error) {
	var report folderSyncReport
	vault, err := openPlainFolderBinding(ctx, db, folder)
	if err != nil {
		return report, err
	}
	if err := refuseUnmovedFolderLogs(folder); err != nil {
		return report, err
	}
	var local string
	if err := db.QueryRowContext(ctx, `SELECT value FROM meta WHERE key='device'`).Scan(&local); err != nil {
		return report, err
	}
	if _, err := db.ExecContext(ctx, `DELETE FROM meta WHERE key='blobs_whole'`); err != nil {
		return report, err
	}
	index, err := indexPlainFolder(folder, local)
	if err != nil {
		return report, err
	}
	remaining := slices.Sorted(maps.Keys(index))
	for len(remaining) != 0 {
		missing := map[string]uint64{}
		for _, peer := range remaining {
			count, gap, err := pullPlainFolderPeer(ctx, db, folder, vault, peer, index[peer])
			report.Pulled += count
			if err != nil {
				return report, err
			}
			if gap != 0 {
				missing[peer] = gap
			}
		}
		remaining = slices.Sorted(maps.Keys(missing))
		progress := false
		for _, peer := range remaining {
			// A snapshot from a later peer can cover the gap.
			cursor, err := folderPeerCursor(ctx, db, peer)
			if err != nil {
				return report, err
			}
			progress = progress || cursor >= missing[peer]
		}
		if !progress && len(remaining) != 0 {
			return report, errors.New("folder sync has a log gap with no covering snapshot")
		}
	}
	if err := verifyPlainFolderVault(folder, vault); err != nil {
		return report, err
	}
	if err := finishPlainFolderPull(ctx, db, now); err != nil {
		return report, err
	}
	report.Pushed, err = pushBoundFolderOutbox(ctx, db, folder, vault)
	if err != nil {
		return report, err
	}
	return report, compactPlainFolder(ctx, db, folder, vault, local, now)
}

// gap is the missing sequence, or zero when the peer is up to date.
func pullPlainFolderPeer(ctx context.Context, db *sql.DB, folder *os.Root, vault, peer string, files folderPeerFiles) (count int, gap uint64, err error) {
	cursor, err := folderPeerCursor(ctx, db, peer)
	if err != nil {
		return count, 0, err
	}
	for cursor < max(files.latestLog, files.snapshot) {
		seq, dir := cursor+1, "lists/log"
		snapshot := !files.logs[seq]
		if snapshot {
			if files.snapshot <= cursor {
				return count, seq, nil
			}
			seq, dir = files.snapshot, "lists/snap"
		}
		name := dir + "/" + folderBatchName(peer, seq)
		body, err := readFolderFile(folder, name, folderBatchLimit)
		if err != nil {
			return count, 0, fmt.Errorf("read %s: %w", name, err)
		}
		if err := verifyPlainFolderVault(folder, vault); err != nil {
			return count, 0, err
		}
		n, err := mergeSyncFile(ctx, db, peer, seq, snapshot, body)
		if err != nil {
			return count, 0, fmt.Errorf("merge %s: %w", name, err)
		}
		count += n
		cursor = seq
	}
	return count, 0, nil
}

type folderPeerFiles struct {
	logs                map[uint64]bool
	latestLog, snapshot uint64
}

func indexPlainFolder(folder *os.Root, local string) (map[string]folderPeerFiles, error) {
	index := map[string]folderPeerFiles{}
	// shortcut: read both directories until the transport can cache markers (S17).
	for _, dir := range []string{"lists/log", "lists/snap"} {
		entries, err := fs.ReadDir(folder.FS(), dir)
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return nil, err
		}
		for _, entry := range entries {
			name := entry.Name()
			logName := logNameFromMarker(name)
			peer, seq, ok := parseFolderBatchName(logName)
			if !ok || peer == local || seq == 0 {
				continue
			}
			files := index[peer]
			if dir == "lists/snap" || logName != name {
				files.snapshot = max(files.snapshot, seq)
			} else {
				if files.logs == nil {
					files.logs = map[uint64]bool{}
				}
				files.logs[seq] = true
				files.latestLog = max(files.latestLog, seq)
			}
			index[peer] = files
		}
	}
	return index, nil
}

func folderPeerCursor(ctx context.Context, db *sql.DB, peer string) (uint64, error) {
	var cursor uint64
	err := db.QueryRowContext(ctx, `SELECT coalesce((SELECT seq FROM peers WHERE device=?),0)`, peer).Scan(&cursor)
	return cursor, err
}

func finishPlainFolderPull(ctx context.Context, db *sql.DB, now time.Time) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	clock, err := writeClock(ctx, tx)
	if err != nil {
		return err
	}
	w := importWriter{registerProjector: registerProjector{ctx: ctx, tx: tx}, clock: clock, now: now}
	if err := w.exec(`DELETE FROM meta WHERE key='tidy_hold'`); err != nil {
		return err
	}
	ids, err := w.strings(`SELECT id FROM tasks`)
	if err != nil {
		return err
	}
	tasks := make(map[string]bool, len(ids))
	for _, id := range ids {
		tasks[id] = true
	}
	if len(tasks) != 0 {
		if err := w.tidy(tasks); err != nil {
			return err
		}
	}
	if err := w.exec(`INSERT INTO meta(key,value) VALUES ('blobs_whole','1') ON CONFLICT(key) DO UPDATE SET value=excluded.value`); err != nil {
		return err
	}
	return tx.Commit()
}
