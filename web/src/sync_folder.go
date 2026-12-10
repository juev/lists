package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"database/sql"
	json "encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"strconv"
	"strings"

	"github.com/juev/lists/web/internal/hlc"
	"github.com/juev/lists/web/internal/store"
	"github.com/juev/lists/web/internal/syncwire"
)

const folderBatchLimit = syncwire.MaxBatchSize + 1<<20 // compressed data can be larger than its input

// openPlainFolderBinding continues an already initialized Rust folder setup.
// The old process must have stopped before Go opens the data directory.
func openPlainFolderBinding(ctx context.Context, db *sql.DB, folder *os.Root) (string, error) {
	vault, err := readPlainFolderVault(folder)
	if err != nil {
		return "", err
	}
	if err := bindPlainFolder(ctx, db, folder, vault); err != nil {
		return "", err
	}
	return vault, nil
}

func pushBoundFolderOutbox(ctx context.Context, db *sql.DB, folder *os.Root, vault string) (int, error) {
	return store.PushOutbox(ctx, db, func(_ context.Context, device string, seq uint64, body []byte) error {
		return publishFolderLog(folder, vault, device, seq, body)
	})
}

func verifyPlainFolderVault(folder *os.Root, expected string) error {
	got, err := readPlainFolderVault(folder)
	if err != nil {
		return err
	}
	if got != expected {
		return errors.New("folder vault changed during sync")
	}
	return nil
}

func readPlainFolderVault(folder *os.Root) (string, error) {
	data, err := readFolderFile(folder, "lists/vault.json", 4096)
	if err != nil {
		return "", err
	}
	var vault struct {
		Format uint32 `json:"format"`
		ID     string `json:"vault"`
	}
	if err := json.Unmarshal(data, &vault); err != nil {
		return "", fmt.Errorf("unreadable folder vault: %w", err)
	}
	if vault.Format != syncwire.Format || vault.ID == "" {
		return "", errors.New("folder outbox requires an initialized plaintext format 2 vault")
	}
	return vault.ID, nil
}

func refuseUnmovedFolderLogs(folder *os.Root) error {
	entries, err := fs.ReadDir(folder.FS(), "lists/v1/log")
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if _, _, ok := parseFolderBatchName(logNameFromMarker(entry.Name())); ok {
			return errors.New("folder contains sync files from before the storage move")
		}
	}
	return nil
}

func logNameFromMarker(name string) string {
	if stem, ok := strings.CutSuffix(name, ".snap"); ok {
		return stem + ".jsonl"
	}
	return name
}

func bindPlainFolder(ctx context.Context, db *sql.DB, folder *os.Root, vault string) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	clock, err := writeClock(ctx, tx)
	if err != nil {
		return err
	}
	var config, bound, sequence string
	var pendingTransition bool
	var firstQueued, lastQueued, queued uint64
	if err := tx.QueryRowContext(ctx, `SELECT
		coalesce((SELECT value FROM meta WHERE key='sync'),''),
		coalesce((SELECT value FROM meta WHERE key='go_folder_vault'),''),
		coalesce((SELECT value FROM meta WHERE key='own_seq'),'0'),
		EXISTS(SELECT 1 FROM meta WHERE key IN ('sealed_vault','clear_files','replace_remote','force_snapshot')),
		coalesce(min(seq),0),coalesce(max(seq),0),count(*) FROM outbox`,
	).Scan(&config, &bound, &sequence, &pendingTransition, &firstQueued, &lastQueued, &queued); err != nil {
		return err
	}
	var settings struct {
		Kind string `json:"kind"`
		Path string `json:"path"`
	}
	if err := json.Unmarshal([]byte(config), &settings); err != nil || settings.Kind != "folder" || settings.Path == "" {
		return errors.New("database has no existing Rust folder configuration")
	}
	configured, err := os.Stat(settings.Path)
	if err != nil {
		return err
	}
	opened, err := folder.Stat(".")
	if err != nil {
		return err
	}
	if !os.SameFile(configured, opened) || pendingTransition || (bound != "" && bound != vault) {
		return errors.New("folder does not match the database's current plaintext sync state")
	}
	if bound != "" {
		return tx.Commit()
	}

	ownSeq, err := strconv.ParseUint(sequence, 10, 64)
	if err != nil || ownSeq > syncwire.MaxSequence {
		return errors.New("invalid local log sequence")
	}
	acked := ownSeq
	if queued != 0 {
		if firstQueued == 0 || lastQueued != ownSeq || lastQueued-firstQueued+1 != queued {
			return errors.New("folder outbox is not a contiguous suffix")
		}
		acked = firstQueued - 1
	}
	if err := checkFolderHistory(folder, clock.Device(), acked, ownSeq); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO meta(key,value) VALUES ('go_folder_vault',?)`, vault); err != nil {
		return err
	}
	return tx.Commit()
}

func checkFolderHistory(folder *os.Root, device string, acked, ownSeq uint64) error {
	found := false
	for _, dir := range []string{"lists/log", "lists/snap"} {
		entries, err := fs.ReadDir(folder.FS(), dir)
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return err
		}
		for _, entry := range entries {
			name := entry.Name()
			peer, seq, ok := parseFolderBatchName(name)
			if !ok || peer != device {
				continue
			}
			if seq > ownSeq || (dir == "lists/snap" && seq > acked) {
				return errors.New("folder contains newer local history than the database")
			}
			if seq != acked {
				continue
			}
			data, err := readFolderFile(folder, dir+"/"+name, folderBatchLimit)
			if err != nil {
				return err
			}
			batch, err := syncwire.Decode(data)
			if err != nil || batch.Header.Device != device || batch.Header.Seq != seq {
				return errors.New("folder has an unreadable local checkpoint")
			}
			found = true
		}
	}
	if !found {
		return errors.New("folder is missing the last acknowledged local checkpoint")
	}
	return nil
}

func folderBatchName(device string, seq uint64) string {
	return fmt.Sprintf("%s-%010d.jsonl", device, seq)
}

func parseFolderBatchName(name string) (string, uint64, bool) {
	stem, ok := strings.CutSuffix(name, ".jsonl")
	if !ok {
		return "", 0, false
	}
	device, sequence, _ := strings.Cut(stem, "-")
	if !hlc.ValidDeviceID(device) || len(sequence) != 10 {
		return "", 0, false
	}
	seq, err := strconv.ParseUint(sequence, 10, 64)
	return device, seq, err == nil
}

func readFolderFile(folder *os.Root, name string, limit int64) ([]byte, error) {
	file, err := openPinnedRegular(folder, name)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, limit+1))
	if int64(len(data)) > limit {
		return nil, fmt.Errorf("folder file %q exceeds %d bytes", name, limit)
	}
	return data, err
}

func publishFolderLog(folder *os.Root, vault, device string, seq uint64, body []byte) error {
	return publishFolderFile(folder, vault, "lists/log/"+folderBatchName(device, seq), body, false)
}

func publishFolderFile(folder *os.Root, vault, target string, body []byte, replace bool) error {
	parent := path.Dir(target)
	if err := folder.MkdirAll(parent, 0700); err != nil {
		return err
	}
	part := parent + "/.lists-" + rand.Text() + ".part"
	file, err := folder.OpenFile(part, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	defer folder.Remove(part)
	_, err = file.Write(body)
	if err == nil {
		err = file.Sync()
	}
	if err := errors.Join(err, file.Close()); err != nil {
		return err
	}
	if err := verifyPlainFolderVault(folder, vault); err != nil {
		return err
	}
	// Snapshots can be rewritten at the same sequence; logs are immutable.
	if replace {
		if err := folder.Rename(part, target); err != nil {
			return err
		}
	} else if err := folder.Link(part, target); err != nil {
		if !errors.Is(err, fs.ErrExist) {
			return err
		}
		existing, err := readFolderFile(folder, target, int64(len(body)))
		if err != nil {
			return err
		}
		if !bytes.Equal(existing, body) {
			return fmt.Errorf("different log already exists: %w", fs.ErrExist)
		}
	}
	return syncFolderDirectory(folder, parent)
}

func syncFolderDirectory(folder *os.Root, path string) error {
	dir, err := folder.Open(path)
	if err != nil {
		return err
	}
	return errors.Join(dir.Sync(), dir.Close())
}
