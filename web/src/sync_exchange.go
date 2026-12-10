package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"maps"
	"os"
	"slices"
	"time"

	"github.com/juev/lists/web/internal/store"
)

type registerSyncReport struct{ Pulled, Pushed int }

// exchangePlainFolderRegisters runs the field pass on an already configured
// Rust store. The caller serializes passes for the same database.
func exchangePlainFolderRegisters(ctx context.Context, db *sql.DB, folder *os.Root, now time.Time) (registerSyncReport, error) {
	vault, err := openPlainFolderBinding(ctx, db, folder)
	if err != nil {
		return registerSyncReport{}, err
	}
	return exchangePlainRegisters(ctx, db, folderSyncFiles{folder}, vault, now)
}

func exchangePlainRegisters(ctx context.Context, db *sql.DB, remote syncFiles, vault string, now time.Time) (registerSyncReport, error) {
	return exchangeRegisters(ctx, db, remote, now, func() error { return verifyPlainVault(remote, vault) })
}

func exchangeRegisters(ctx context.Context, db *sql.DB, remote syncFiles, now time.Time, checkVault func() error) (registerSyncReport, error) {
	var report registerSyncReport
	if err := refuseUnmovedLogs(remote); err != nil {
		return report, err
	}
	var local string
	if err := db.QueryRowContext(ctx, `SELECT value FROM meta WHERE key='device'`).Scan(&local); err != nil {
		return report, err
	}
	if _, err := db.ExecContext(ctx, `DELETE FROM meta WHERE key='blobs_whole'`); err != nil {
		return report, err
	}
	index, err := indexSyncFiles(remote, local)
	if err != nil {
		return report, err
	}
	remaining := slices.Sorted(maps.Keys(index))
	for len(remaining) != 0 {
		missing := map[string]uint64{}
		for _, peer := range remaining {
			count, gap, err := pullSyncPeer(ctx, db, remote, checkVault, peer, index[peer])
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
			cursor, err := syncPeerCursor(ctx, db, peer)
			if err != nil {
				return report, err
			}
			progress = progress || cursor >= missing[peer]
		}
		if !progress && len(remaining) != 0 {
			return report, errors.New("sync log gap has no covering snapshot")
		}
	}
	if err := checkVault(); err != nil {
		return report, err
	}
	if err := finishPlainPull(ctx, db, now); err != nil {
		return report, err
	}
	report.Pushed, err = store.PushOutbox(ctx, db, func(_ context.Context, device string, seq uint64, body []byte) error {
		return remote.Put("lists/log/"+folderBatchName(device, seq), body, false, checkVault)
	})
	if err != nil {
		return report, err
	}
	return report, compactRegisters(ctx, db, remote, checkVault, local, now)
}

// gap is the missing sequence, or zero when the peer is up to date.
func pullSyncPeer(ctx context.Context, db *sql.DB, remote syncFiles, checkVault func() error, peer string, files peerSyncFiles) (count int, gap uint64, err error) {
	cursor, err := syncPeerCursor(ctx, db, peer)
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
		body, err := remote.Get(name, folderBatchLimit)
		if err != nil {
			return count, 0, fmt.Errorf("read %s: %w", name, err)
		}
		if err := checkVault(); err != nil {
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

type peerSyncFiles struct {
	logs                map[uint64]bool
	latestLog, snapshot uint64
}

func indexSyncFiles(remote syncFiles, local string) (map[string]peerSyncFiles, error) {
	index := map[string]peerSyncFiles{}
	// shortcut: read both directories until the transport can cache markers (S17).
	for _, dir := range []string{"lists/log", "lists/snap"} {
		names, err := remote.List(dir)
		if err != nil {
			return nil, err
		}
		for _, name := range names {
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

func syncPeerCursor(ctx context.Context, db *sql.DB, peer string) (uint64, error) {
	var cursor uint64
	err := db.QueryRowContext(ctx, `SELECT coalesce((SELECT seq FROM peers WHERE device=?),0)`, peer).Scan(&cursor)
	return cursor, err
}

func finishPlainPull(ctx context.Context, db *sql.DB, now time.Time) error {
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
