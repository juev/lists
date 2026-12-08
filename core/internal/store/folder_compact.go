package store

import (
	"bytes"
	"compress/gzip"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"strconv"

	"github.com/juev/lists/core/internal/folder"
	"github.com/juev/lists/core/internal/syncwire"
	"github.com/juev/lists/core/internal/webdav"
)

// CompactFolder replaces this device's acknowledged logs with a plaintext snapshot.
func CompactFolder(ctx context.Context, db *sql.DB, remote folder.Store) error {
	return compactFolder(ctx, db, remote, remote.Root)
}

func CompactSealedFolder(ctx context.Context, db *sql.DB, remote folder.Store, passphrase string) error {
	sealed, err := openSealedVault(remote, passphrase)
	if err != nil {
		return err
	}
	return compactFolder(ctx, db, sealed, remote.Root)
}

func compactFolder(ctx context.Context, db *sql.DB, remote registerRemote, root *os.Root) error {
	return compact(ctx, db, remote, func() error {
		parent, err := root.Open("lists")
		if err != nil {
			return err
		}
		return errors.Join(parent.Sync(), parent.Close())
	}, root.Remove)
}

func CompactWebDAV(ctx context.Context, db *sql.DB, remote *webdav.Store) error {
	return compact(ctx, db, remote, nil, remote.Remove)
}

func CompactSealedWebDAV(ctx context.Context, db *sql.DB, remote *webdav.Store, passphrase string) error {
	sealed, err := openSealedVault(remote, passphrase)
	if err != nil {
		return err
	}
	return compact(ctx, db, sealed, nil, remote.Remove)
}

func compact(ctx context.Context, db *sql.DB, remote registerRemote, syncParent func() error, remove func(string) error) error {
	vault, err := folderVault(remote)
	if err != nil {
		return err
	}
	return writeTransaction(ctx, db, func(tx *sql.Tx) error {
		// Keep the snapshot and the remote prune below on the same local writer lock.
		if _, err := tx.ExecContext(ctx, `UPDATE meta SET value=value WHERE key='schema_version'`); err != nil {
			return err
		}
		var device, bound, own string
		var blocked bool
		if err := tx.QueryRowContext(ctx, `SELECT value,
			coalesce((SELECT value FROM meta WHERE key='go_folder_vault'),''),
			coalesce((SELECT value FROM meta WHERE key='own_seq'), '0'),
			EXISTS(SELECT 1 FROM meta WHERE key IN ('sync','sealed_vault'))
			OR EXISTS(SELECT 1 FROM outbox) OR EXISTS(SELECT 1 FROM fields WHERE dirty=1)
			FROM meta WHERE key='device'`).Scan(&device, &bound, &own, &blocked); err != nil {
			return err
		}
		seq, err := strconv.ParseInt(own, 10, 64)
		if err != nil || seq <= 0 || bound != vault || blocked || !validFolderDevice(device) {
			return errors.New("folder compaction requires a bound store with all changes published")
		}
		changes, err := syncChanges(ctx, tx, `SELECT kind,id,field,value,stamp FROM fields ORDER BY kind,id,field`)
		if err != nil {
			return err
		}
		covers := map[string]uint64{device: uint64(seq)}
		rows, err := tx.QueryContext(ctx, `SELECT device,seq FROM peers`)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var peer string
			var n uint64
			if err := rows.Scan(&peer, &n); err != nil {
				return err
			}
			if !validFolderDevice(peer) || peer == device {
				return errors.New("invalid snapshot peer")
			}
			covers[peer] = n
		}
		if err := errors.Join(rows.Err(), rows.Close()); err != nil {
			return err
		}
		body, err := syncwire.Encode(syncwire.Batch{Header: syncwire.Header{Version: 2, Device: device, Seq: uint64(seq), Count: len(changes), Covers: covers}, Changes: changes})
		if err != nil {
			return err
		}
		var compressed bytes.Buffer
		z := gzip.NewWriter(&compressed)
		_, err = z.Write(body)
		if err := errors.Join(err, z.Close()); err != nil {
			return err
		}
		checkVault := func() error {
			id, err := folderVault(remote)
			if err != nil || id != vault {
				return errors.Join(errors.New("vault changed during compaction"), err)
			}
			return nil
		}
		stem := fmt.Sprintf("%s-%010d", device, seq)
		if err := checkVault(); err != nil {
			return err
		}
		for _, object := range []struct {
			name string
			body []byte
		}{{"lists/snap/" + stem + ".jsonl", compressed.Bytes()}, {"lists/log/" + stem + ".snap", nil}} {
			if err := remote.Publish(object.name, object.body); err != nil {
				return err
			}
			got, err := remote.Get(object.name)
			if err != nil || got == nil || !bytes.Equal(got, object.body) {
				return errors.Join(errors.New("could not verify published compaction object"), err)
			}
		}
		if syncParent != nil {
			if err := syncParent(); err != nil {
				return err
			}
		}
		for _, files := range []struct {
			dir, suffix string
			through     int64
		}{
			{"lists/log", ".jsonl", seq}, {"lists/log", ".snap", seq - 1}, {"lists/snap", ".jsonl", seq - 1},
		} {
			index, err := indexFolderFiles(remote, files.dir, files.suffix)
			if err != nil {
				return err
			}
			if err := checkVault(); err != nil {
				return err
			}
			for n, name := range index[device] {
				if n <= files.through {
					if err := remove(name); err != nil && !errors.Is(err, fs.ErrNotExist) {
						return err
					}
				}
			}
		}
		return nil
	})
}
