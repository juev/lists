package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"math"
	"strconv"

	"github.com/juev/lists/web/internal/hlc"
	"github.com/juev/lists/web/internal/syncwire"
)

// PushOutbox freezes dirty registers in SQLite before publishing them (S9).
// The caller binds publish to the current vault. A publication must be
// idempotent on identical bytes and refuse a different file under that number.
func PushOutbox(
	ctx context.Context,
	db *sql.DB,
	publish func(ctx context.Context, device string, seq uint64, body []byte) error,
) (int, error) {
	device, err := freezeLog(ctx, db)
	if err != nil {
		return 0, err
	}
	var pushed int
	for {
		var seq uint64
		var body []byte
		var count int
		err := db.QueryRowContext(ctx, `SELECT seq,body,changes FROM outbox ORDER BY seq LIMIT 1`).Scan(&seq, &body, &count)
		if errors.Is(err, sql.ErrNoRows) {
			return pushed, nil
		}
		if err != nil {
			return pushed, err
		}
		batch, err := syncwire.Decode(body)
		if err != nil {
			return pushed, fmt.Errorf("outbox log %d: %w", seq, err)
		}
		if seq == 0 || seq > syncwire.MaxSequence || batch.Header.Device != device ||
			batch.Header.Seq != seq || batch.Header.Count != count || len(batch.Header.Covers) != 0 {
			return pushed, fmt.Errorf("outbox log %d does not match its stored identity", seq)
		}
		// In particular, never re-encode a body frozen by the Rust server.
		if err := publish(ctx, device, seq, body); err != nil {
			return pushed, err
		}
		acked, err := acknowledgeLog(ctx, db, seq, body)
		if err != nil {
			return pushed, err
		}
		if acked {
			pushed += count
		}
	}
}

func freezeLog(ctx context.Context, db *sql.DB) (string, error) {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	var schema, derived, device, sequence string
	var latestQueued uint64
	if err := tx.QueryRowContext(ctx, `SELECT
		coalesce((SELECT value FROM meta WHERE key='schema_version'), ''),
		coalesce((SELECT value FROM meta WHERE key='derived_version'), ''),
		coalesce((SELECT value FROM meta WHERE key='device'), ''),
		coalesce((SELECT value FROM meta WHERE key='own_seq'), '0'),
		coalesce((SELECT max(seq) FROM outbox), 0)`).Scan(&schema, &derived, &device, &sequence, &latestQueued); err != nil {
		return "", err
	}
	if schema != "2" || derived != "5" {
		return "", errUnsupportedSchema
	}
	if !hlc.ValidDeviceID(device) {
		return "", errors.New("invalid local device ID")
	}
	last, err := strconv.ParseUint(sequence, 10, 64)
	if err != nil || last > syncwire.MaxSequence || latestQueued > last {
		return "", errors.New("invalid local log sequence")
	}
	changes, err := readSyncChanges(ctx, tx, `SELECT kind,id,field,value,stamp FROM fields WHERE dirty=1 ORDER BY stamp,kind,id,field`)
	if err != nil {
		return "", err
	}
	if len(changes) == 0 {
		return device, tx.Commit()
	}
	if last == syncwire.MaxSequence {
		return "", errors.New("local log sequence exhausted")
	}
	next := last + 1
	body, err := syncwire.Encode(syncwire.Batch{
		Header:  syncwire.Header{Version: syncwire.Format, Device: device, Seq: next, Count: len(changes)},
		Changes: changes,
	})
	if err != nil {
		return "", err
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO outbox(seq,body,changes) VALUES (?,?,?)`, next, body, len(changes)); err != nil {
		return "", err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE fields SET dirty=0 WHERE dirty=1`); err != nil {
		return "", err
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO meta(key,value) VALUES ('own_seq',?)
		ON CONFLICT(key) DO UPDATE SET value=excluded.value`, strconv.FormatUint(next, 10)); err != nil {
		return "", err
	}
	return device, tx.Commit()
}

func readSyncChanges(ctx context.Context, tx *sql.Tx, query string) ([]syncwire.Change, error) {
	rows, err := tx.QueryContext(ctx, query)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var changes []syncwire.Change
	for rows.Next() {
		var change syncwire.Change
		var raw string
		if err := rows.Scan(&change.Kind, &change.ID, &change.Field, &raw, &change.Stamp); err != nil {
			return nil, err
		}
		change.Value = []byte(raw)
		changes = append(changes, change)
	}
	return changes, rows.Err()
}

// SnapshotBatch reads the registers and coverage from the same transaction.
func SnapshotBatch(ctx context.Context, tx *sql.Tx, device string, seq uint64) (syncwire.Batch, error) {
	changes, err := readSyncChanges(ctx, tx, `SELECT kind,id,field,value,stamp FROM fields ORDER BY kind,id,field`)
	if err != nil {
		return syncwire.Batch{}, err
	}
	covers := map[string]uint64{device: seq}
	rows, err := tx.QueryContext(ctx, `SELECT device,seq FROM peers`)
	if err != nil {
		return syncwire.Batch{}, err
	}
	defer rows.Close()
	for rows.Next() {
		var peer string
		var cursor uint64
		if err := rows.Scan(&peer, &cursor); err != nil {
			return syncwire.Batch{}, err
		}
		if !hlc.ValidDeviceID(peer) || peer == device || cursor > syncwire.MaxSequence {
			return syncwire.Batch{}, errors.New("invalid snapshot peer cursor")
		}
		covers[peer] = cursor
	}
	return syncwire.Batch{
		Header:  syncwire.Header{Version: syncwire.Format, Device: device, Seq: seq, Count: len(changes), Covers: covers},
		Changes: changes,
	}, rows.Err()
}

func acknowledgeLog(ctx context.Context, db *sql.DB, seq uint64, body []byte) (bool, error) {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return false, err
	}
	defer tx.Rollback()
	result, err := tx.ExecContext(ctx, `DELETE FROM outbox WHERE seq=? AND body=?`, seq, body)
	if err != nil {
		return false, err
	}
	deleted, err := result.RowsAffected()
	if err != nil || deleted == 0 {
		return false, err
	}
	var bytesText string
	if err := tx.QueryRowContext(ctx, `SELECT coalesce((SELECT value FROM meta WHERE key='log_bytes'),'0')`).Scan(&bytesText); err != nil {
		return false, err
	}
	total, err := strconv.ParseUint(bytesText, 10, 64)
	if err != nil || total > math.MaxUint64-uint64(len(body)) {
		return false, errors.New("invalid local log size")
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO meta(key,value) VALUES ('log_bytes',?)
		ON CONFLICT(key) DO UPDATE SET value=excluded.value`, strconv.FormatUint(total+uint64(len(body)), 10)); err != nil {
		return false, err
	}
	return true, tx.Commit()
}
