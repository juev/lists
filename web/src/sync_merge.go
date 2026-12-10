package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"maps"
	"slices"

	"github.com/juev/lists/web/internal/hlc"
	"github.com/juev/lists/web/internal/syncwire"
)

// mergeSyncFile applies one file from the bound vault. The caller supplies its
// identity from the listing; a filename alone cannot advance a cursor.
func mergeSyncFile(ctx context.Context, db *sql.DB, device string, seq uint64, snapshot bool, body []byte) (int, error) {
	batch, err := syncwire.Decode(body)
	if err != nil {
		return 0, err
	}
	header := batch.Header
	if !hlc.ValidDeviceID(device) || seq > syncwire.MaxSequence || header.Device != device ||
		header.Seq != seq || (!snapshot && (seq == 0 || len(header.Covers) != 0)) {
		return 0, errors.New("sync file does not match its listed identity")
	}
	for peer, covered := range header.Covers {
		if !hlc.ValidDeviceID(peer) || covered > syncwire.MaxSequence {
			return 0, errors.New("invalid snapshot coverage cursor")
		}
	}

	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()
	clock, err := writeClock(ctx, tx)
	if err != nil {
		return 0, err
	}
	if device == clock.Device() {
		return 0, errors.New("cannot pull a local sync file")
	}
	var cursor uint64
	if err := tx.QueryRowContext(ctx, `SELECT coalesce((SELECT seq FROM peers WHERE device=?),0)`, device).Scan(&cursor); err != nil {
		return 0, err
	}
	if seq <= cursor {
		return 0, nil
	}
	if !snapshot && seq != cursor+1 {
		return 0, fmt.Errorf("sync log gap for %s: expected %d, got %d", device, cursor+1, seq)
	}

	projector := registerProjector{ctx: ctx, tx: tx}
	changed, err := projector.mergeRegisters(batch.Changes)
	if err != nil {
		return 0, err
	}
	if changed != 0 {
		// S42: a later file may still mark the parent as a project.
		if err := projector.exec(`INSERT INTO meta(key,value) VALUES ('tidy_hold','1')
			ON CONFLICT(key) DO UPDATE SET value=excluded.value`); err != nil {
			return 0, err
		}
	}
	cursors := header.Covers
	if cursors == nil {
		cursors = make(map[string]uint64, 1)
	}
	delete(cursors, clock.Device())
	cursors[device] = seq
	for _, peer := range slices.Sorted(maps.Keys(cursors)) {
		if err := projector.exec(`INSERT INTO peers(device,seq) VALUES (?,?)
			ON CONFLICT(device) DO UPDATE SET seq=max(seq,excluded.seq)`, peer, cursors[peer]); err != nil {
			return 0, err
		}
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	return changed, nil
}

func (w registerProjector) mergeRegisters(changes []syncwire.Change) (int, error) {
	type entity struct{ kind, id string }
	touched := map[entity]bool{}
	changed := 0
	for _, c := range changes {
		if c.Kind == "" || c.ID == "" || c.Field == "" ||
			max(len(c.Kind), len(c.ID), len(c.Field)) > maxRegisterKeyBytes || !hlc.Valid(c.Stamp) {
			continue // Rust skips malformed registers in a complete batch.
		}
		result, err := w.tx.ExecContext(w.ctx, `INSERT INTO fields(kind,id,field,value,stamp,dirty) VALUES(?,?,?,?,?,0)
			ON CONFLICT(kind,id,field) DO UPDATE SET value=excluded.value,stamp=excluded.stamp,dirty=0
			WHERE excluded.stamp>fields.stamp`, c.Kind, c.ID, c.Field, string(c.Value), c.Stamp)
		if err != nil {
			return 0, err
		}
		count, err := result.RowsAffected()
		if err != nil {
			return 0, err
		}
		if count != 0 {
			touched[entity{c.Kind, c.ID}] = true
			changed++
		}
	}
	tasks := map[string]bool{}
	lists := map[string]string{}
	for e := range touched {
		var err error
		switch e.kind {
		case "task":
			tasks[e.id] = true
			err = w.projectTask(e.id)
		case "list":
			lists[e.id] = e.id
			err = w.projectList(e.id)
		case "filter":
			err = w.projectFilter(e.id)
		case "attachment":
			err = w.projectAttachment(e.id)
		case "blob":
			err = w.exec(`DELETE FROM blobs_uploaded WHERE sha256=?`, e.id)
		}
		if err != nil {
			return 0, err
		}
	}
	if len(tasks)+len(lists) != 0 {
		if err := w.tree(tasks, lists); err != nil {
			return 0, err
		}
	}
	return changed, nil
}
