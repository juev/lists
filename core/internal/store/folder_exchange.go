package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/juev/lists/core/internal/folder"
	"github.com/juev/lists/core/internal/registers"
	"github.com/juev/lists/core/internal/syncwire"
)

type ExchangeReport struct{ Pulled, Pushed int }

// InitializeFolder creates a v2 vault without touching an existing Lists directory.
func InitializeFolder(remote folder.Store, now time.Time) error {
	if err := remote.Root.Mkdir("lists", 0700); err != nil {
		return fmt.Errorf("create Lists vault: %w", err)
	}
	id := newTaskID(now)
	for _, file := range []struct {
		name   string
		format int
	}{{"lists/vault.json", 2}, {"lists/v1/vault.json", 3}} {
		body := fmt.Appendf(nil, `{"format":%d,"vault":%q}`, file.format, id)
		if err := remote.Publish(file.name, body); err != nil {
			return err
		}
	}
	for _, name := range []string{"lists", "."} {
		dir, err := remote.Root.Open(name)
		if err != nil {
			return err
		}
		if err := errors.Join(dir.Sync(), dir.Close()); err != nil {
			return err
		}
	}
	return nil
}

type registerRemote interface {
	Get(name string) ([]byte, error)
	List(dir string) ([]string, error)
	Publish(name string, data []byte) error
}

// ExchangeRegisters performs the register pass on an existing plaintext v2 vault.
func ExchangeRegisters(ctx context.Context, db *sql.DB, remote registerRemote, now time.Time) (ExchangeReport, error) {
	vault, err := folderVault(remote)
	if err != nil {
		return ExchangeReport{}, err
	}
	logs, err := indexFolderFiles(remote, "lists/log", ".jsonl")
	if err != nil {
		return ExchangeReport{}, err
	}
	snaps, err := indexFolderFiles(remote, "lists/snap", ".jsonl")
	if err != nil {
		return ExchangeReport{}, err
	}
	var report ExchangeReport
	var device string
	err = writeTransaction(ctx, db, func(tx *sql.Tx) error {
		var bound string
		var existing, configured bool
		if err := tx.QueryRowContext(ctx, `SELECT value,
			coalesce((SELECT value FROM meta WHERE key='go_folder_vault'),''),
			EXISTS(SELECT 1 FROM meta WHERE key IN ('sync','sealed_vault')),
			EXISTS(SELECT 1 FROM peers) OR EXISTS(SELECT 1 FROM outbox) OR EXISTS(SELECT 1 FROM meta WHERE key='own_seq')
			FROM meta WHERE key='device'`).Scan(&device, &bound, &configured, &existing); err != nil {
			return err
		}
		if !validFolderDevice(device) {
			return errors.New("invalid local device ID")
		}
		// shortcut: only bind a fresh sync state once; switching vaults must await the full sync settings flow.
		if (bound == "" && existing) || (bound != "" && bound != vault) {
			return errors.New("folder does not match the bound Go sync state")
		}
		if configured {
			return errors.New("folder exchange refuses externally configured sync state")
		}
		if _, err := tx.ExecContext(ctx, `INSERT OR IGNORE INTO meta(key,value) VALUES ('go_folder_vault',?)`, vault); err != nil {
			return err
		}
		devices := map[string]bool{}
		for d := range logs {
			devices[d] = true
		}
		for d := range snaps {
			devices[d] = true
		}
		delete(devices, device)
		for _, peer := range slices.Sorted(maps.Keys(devices)) {
			count, err := pullFolderPeer(ctx, tx, remote, peer, device, logs[peer], snaps[peer])
			if err != nil {
				return err
			}
			report.Pulled += count
		}
		if report.Pulled != 0 {
			if err := rebuildTree(ctx, tx); err != nil {
				return err
			}
			clock, err := loadWriteClock(ctx, tx)
			if err != nil {
				return err
			}
			if err := tidySubtasks(ctx, tx, clock, now); err != nil {
				return err
			}
		}
		return freezeFolderLog(ctx, tx, device)
	})
	if err != nil {
		return ExchangeReport{}, err
	}
	for {
		var seq int64
		var body []byte
		var n int
		err := db.QueryRowContext(ctx, `SELECT seq,body,changes FROM outbox ORDER BY seq LIMIT 1`).Scan(&seq, &body, &n)
		if errors.Is(err, sql.ErrNoRows) {
			return report, nil
		}
		if err != nil {
			return report, err
		}
		if got, err := folderVault(remote); err != nil || got != vault {
			return report, errors.Join(errors.New("vault changed before file publication"), err)
		}
		name := fmt.Sprintf("lists/log/%s-%010d.jsonl", device, seq)
		if err := remote.Publish(name, body); err != nil {
			return report, err
		}
		if _, err := db.ExecContext(ctx, `DELETE FROM outbox WHERE seq=?`, seq); err != nil {
			return report, err
		}
		report.Pushed += n
	}
}

func folderVault(remote registerRemote) (string, error) {
	if sealed, ok := remote.(*sealedRegisters); ok {
		return sealed.vaultIdentity()
	}
	b, err := remote.Get("lists/vault.json")
	if err != nil {
		return "", err
	}
	var v struct {
		Format uint32
		Vault  string
	}
	if json.Unmarshal(b, &v) != nil || v.Format != 2 || v.Vault == "" || strings.HasPrefix(v.Vault, sealedBinding) {
		return "", errors.New("folder exchange requires an existing unsealed v2 vault")
	}
	return v.Vault, nil
}

func validFolderDevice(id string) bool {
	return len(id) == 12 && strings.Trim(id, "0123456789abcdef") == ""
}

type folderFiles map[int64]string

func indexFolderFiles(remote registerRemote, dir, suffix string) (map[string]folderFiles, error) {
	names, err := remote.List(dir)
	if err != nil {
		return nil, err
	}
	index := map[string]folderFiles{}
	for _, name := range names {
		stem, ok := strings.CutSuffix(name, suffix)
		if !ok {
			continue
		}
		device, raw, _ := strings.Cut(stem, "-")
		n, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || n < 1 || !validFolderDevice(device) || fmt.Sprintf("%010d", n) != raw {
			continue
		}
		if index[device] == nil {
			index[device] = folderFiles{}
		}
		index[device][n] = dir + "/" + name
	}
	return index, nil
}

func pullFolderPeer(ctx context.Context, tx *sql.Tx, remote registerRemote, peer, local string, logs, snaps folderFiles) (int, error) {
	var cursor, latestLog, latestSnap int64
	if err := tx.QueryRowContext(ctx, `SELECT coalesce((SELECT seq FROM peers WHERE device=?),0)`, peer).Scan(&cursor); err != nil {
		return 0, err
	}
	for n := range logs {
		latestLog = max(latestLog, n)
	}
	for n := range snaps {
		latestSnap = max(latestSnap, n)
	}
	count := 0
	for cursor < max(latestLog, latestSnap) {
		seq := cursor + 1
		name := logs[seq]
		snapshot := name == ""
		if snapshot {
			if latestSnap <= cursor {
				return 0, errors.New("missing peer log with no replacement snapshot")
			}
			seq, name = latestSnap, snaps[latestSnap]
		}
		data, err := remote.Get(name)
		if err != nil {
			return 0, err
		}
		batch, err := syncwire.Decode(data)
		if err != nil || batch.Header.Device != peer || batch.Header.Seq != uint64(seq) {
			return 0, errors.Join(errors.New("invalid or missing peer batch"), err)
		}
		if !snapshot && len(batch.Header.Covers) != 0 {
			return 0, errors.New("log unexpectedly claims snapshot coverage")
		}
		type entity struct{ kind, id string }
		touched := map[entity]bool{}
		for _, change := range batch.Changes {
			changed, err := registers.Apply(ctx, tx, change, false)
			if err != nil {
				return 0, err
			}
			if changed {
				touched[entity{change.Kind, change.ID}] = true
				count++
			}
		}
		for e := range touched {
			if err := materializeEntity(ctx, tx, e.kind, e.id); err != nil {
				return 0, err
			}
		}
		if batch.Header.Covers == nil {
			batch.Header.Covers = map[string]uint64{}
		}
		batch.Header.Covers[peer] = uint64(seq)
		delete(batch.Header.Covers, local)
		for dev, covered := range batch.Header.Covers {
			if !validFolderDevice(dev) || covered > 1<<63-1 {
				return 0, errors.New("invalid snapshot coverage")
			}
			if _, err := tx.ExecContext(ctx, `INSERT INTO peers(device,seq) VALUES (?,?)
				ON CONFLICT(device) DO UPDATE SET seq=max(seq,excluded.seq)`, dev, covered); err != nil {
				return 0, err
			}
		}
		cursor = seq
	}
	return count, nil
}

func syncChanges(ctx context.Context, tx *sql.Tx, query string) ([]registers.Change, error) {
	r, err := tx.QueryContext(ctx, query)
	if err != nil {
		return nil, err
	}
	defer r.Close()
	var changes []registers.Change
	for r.Next() {
		var c registers.Change
		var raw string
		if err := r.Scan(&c.Kind, &c.ID, &c.Field, &raw, &c.Stamp); err != nil {
			return nil, err
		}
		c.Value = json.RawMessage(raw)
		changes = append(changes, c)
	}
	return changes, r.Err()
}

func freezeFolderLog(ctx context.Context, tx *sql.Tx, device string) error {
	changes, err := syncChanges(ctx, tx, `SELECT kind,id,field,value,stamp FROM fields WHERE dirty=1 ORDER BY stamp,kind,id,field`)
	if err != nil || len(changes) == 0 {
		return err
	}
	var last string
	if err := tx.QueryRowContext(ctx, `SELECT coalesce((SELECT value FROM meta WHERE key='own_seq'),'0')`).Scan(&last); err != nil {
		return err
	}
	n, err := strconv.ParseUint(last, 10, 63)
	if err != nil || n >= 1<<63-1 {
		return errors.New("invalid local log sequence")
	}
	seq := n + 1
	batch := syncwire.Batch{Header: syncwire.Header{Version: 2, Device: device, Seq: seq, Count: len(changes)}, Changes: changes}
	body, err := syncwire.Encode(batch)
	if err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO outbox(seq,body,changes) VALUES (?,?,?)`, seq, body, batch.Header.Count); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE fields SET dirty=0 WHERE dirty=1`); err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `INSERT OR REPLACE INTO meta(key,value) VALUES ('own_seq',?)`, strconv.FormatUint(seq, 10))
	return err
}
