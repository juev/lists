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
	"github.com/juev/lists/web/internal/syncwire"
)

const folderBatchLimit = syncwire.MaxBatchSize + 1<<20 // compressed data can be larger than its input

// syncFiles is the object storage used by the plaintext register pass.
// Put publishes the complete object; replace is false for immutable logs.
type syncFiles interface {
	List(dir string) ([]string, error)
	Get(name string, limit int64) ([]byte, error)
	Put(name string, body []byte, replace bool, beforePublish func() error) error
	Remove(name string) error
	SyncDir(dir string) error
}

type folderSyncFiles struct{ *os.Root }

func (s folderSyncFiles) List(dir string) ([]string, error) {
	entries, err := fs.ReadDir(s.FS(), dir)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var names []string
	for _, entry := range entries {
		if entry.Type().IsRegular() {
			names = append(names, entry.Name())
		}
	}
	return names, nil
}

func (s folderSyncFiles) Get(name string, limit int64) ([]byte, error) {
	return readFolderFile(s.Root, name, limit)
}

func (s folderSyncFiles) Entries(dir string) ([]string, error) {
	entries, err := fs.ReadDir(s.FS(), dir)
	if err != nil {
		return nil, err
	}
	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() {
			name += "/"
		}
		names = append(names, name)
	}
	return names, nil
}

func (s folderSyncFiles) Create(name string, body []byte) error {
	return s.Put(name, body, false, func() error { return nil })
}

func (s folderSyncFiles) ReplaceByte(name string, limit int64, value byte, locate func([]byte) (int64, error)) error {
	file, err := openPinnedRegularMode(s.Root, name, os.O_RDWR)
	if err != nil {
		return err
	}
	defer file.Close()
	data, err := readFolderFileBody(file, name, limit)
	if err != nil {
		return err
	}
	offset, err := locate(data)
	if err != nil {
		return err
	}
	if offset < 0 || offset >= int64(len(data)) {
		return fs.ErrInvalid
	}
	// Rust publishes replacement headers by rename. Writing the byte on the
	// descriptor can only change the old file, never the replacement.
	if _, err := file.WriteAt([]byte{value}, offset); err != nil {
		return err
	}
	return file.Sync()
}

func (s folderSyncFiles) OpenRead(name string) (io.ReadCloser, error) {
	return openPinnedRegular(s.Root, name)
}

func (s folderSyncFiles) SyncDir(dir string) error {
	return syncFolderDirectory(s.Root, dir)
}

type storedSyncConfig struct {
	Kind string `json:"kind"`
	Path string `json:"path"`
	URL  string `json:"url"`
	User string `json:"user"`
}

// openPlainFolderBinding continues an already initialized Rust folder setup.
// The old process must have stopped before Go opens the data directory.
func openPlainFolderBinding(ctx context.Context, db *sql.DB, folder *os.Root) (string, error) {
	return openPlainSyncBinding(ctx, db, folderSyncFiles{folder}, "folder", folderBindingMatch(folder), false, false)
}

func folderBindingMatch(folder *os.Root) func(storedSyncConfig) (bool, error) {
	return func(config storedSyncConfig) (bool, error) {
		if config.Path == "" {
			return false, nil
		}
		configured, err := os.Stat(config.Path)
		if err != nil {
			return false, err
		}
		opened, err := folder.Stat(".")
		if err != nil {
			return false, err
		}
		return os.SameFile(configured, opened), nil
	}
}

func verifyPlainFolderVault(folder *os.Root, expected string) error {
	return verifyPlainVault(folderSyncFiles{folder}, expected)
}

func verifyPlainVault(remote syncFiles, expected string) error {
	got, err := readPlainVault(remote)
	if err != nil {
		return err
	}
	if got != expected {
		return errors.New("vault changed during sync")
	}
	return nil
}

func refuseUnmovedLogs(remote syncFiles) error {
	names, err := remote.List("lists/v1/log")
	if err != nil {
		return err
	}
	for _, name := range names {
		if _, _, ok := parseFolderBatchName(logNameFromMarker(name)); ok {
			return errors.New("vault contains sync files from before the storage move")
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

func openPlainSyncBinding(ctx context.Context, db *sql.DB, remote plainVaultFiles, kind string, matches func(storedSyncConfig) (bool, error), fieldPass, allowCreate bool) (string, error) {
	var upgrade bool
	vault, err := bindSyncStorage(ctx, db, remote, kind, false, matches, func(state syncBindingState) (string, error) {
		if !fieldPass && state.join != "" {
			return "", errors.New("the first field sync has not opened the vault yet")
		}
		header, err := readPlainVaultHeader(remote, fieldPass)
		if err == nil && header.Format == plainVaultFormat1 {
			upgrade = true
			return header.ID, checkFormat1Layout(remote, header.ID)
		}
		if state.join == "" || (err != nil && !errors.Is(err, fs.ErrNotExist)) {
			return header.ID, err
		}
		return openInitialPlainVault(remote, state.join, allowCreate && !state.used && state.bound == "" && state.queued == 0)
	})
	if err != nil || !upgrade {
		return vault, err
	}
	// Validate the ID and local history before making any change to an old vault.
	if err := upgradePlainVault(remote, vault); err != nil {
		return "", err
	}
	return vault, nil
}

func bindSyncStorage(ctx context.Context, db *sql.DB, remote syncFiles, kind string, sealed bool, matches func(storedSyncConfig) (bool, error), openVault func(syncBindingState) (string, error)) (string, error) {
	bindingKey := "go_" + kind + "_vault"
	if sealed {
		bindingKey = "go_" + kind + "_sealed_vault"
	}
	read, err := db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return "", err
	}
	defer read.Rollback()
	before, err := readSyncBinding(ctx, read, bindingKey)
	if err != nil {
		return "", err
	}
	if err := read.Commit(); err != nil {
		return "", err
	}
	var settings storedSyncConfig
	if err := json.Unmarshal([]byte(before.config), &settings); err != nil || settings.Kind != kind {
		return "", fmt.Errorf("database has no %s sync configuration", kind)
	}
	same, err := matches(settings)
	if err != nil {
		return "", err
	}
	if !same || before.pendingTransition || (!sealed && before.rustSealed != "") {
		return "", errors.New("storage does not match the database's current sync state")
	}
	vault, err := openVault(before)
	if err != nil {
		return "", err
	}
	if (before.bound != "" && before.bound != vault) || (sealed && before.rustSealed != vault) {
		return "", errors.New("storage does not match the database's current sync state")
	}
	if before.bound != "" {
		return vault, nil
	}

	ownSeq, err := strconv.ParseUint(before.sequence, 10, 64)
	if err != nil || ownSeq > syncwire.MaxSequence {
		return "", errors.New("invalid local log sequence")
	}
	acked := ownSeq
	if before.queued != 0 {
		if before.firstQueued == 0 || before.lastQueued != ownSeq || before.lastQueued-before.firstQueued+1 != before.queued {
			return "", errors.New("sync outbox is not a contiguous suffix")
		}
		acked = before.firstQueued - 1
	}
	if err := checkSyncHistory(remote, before.device, acked, ownSeq, before.join != ""); err != nil {
		return "", err
	}
	// A DAV read can stall. Only take the write lock for revalidation and
	// publication of the binding, after the remote checks have completed.
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	current, err := readSyncBinding(ctx, tx, bindingKey)
	if err != nil {
		return "", err
	}
	if current.bound == vault {
		before.bound = vault
		before.join = ""
	}
	if current != before {
		return "", errors.New("database sync state changed while checking the vault")
	}
	if current.bound == vault {
		return vault, nil
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO meta(key,value) VALUES (?,?)`, bindingKey, vault); err != nil {
		return "", err
	}
	if before.join != "" {
		if _, err := tx.ExecContext(ctx, `DELETE FROM meta WHERE key='go_file_join'`); err != nil {
			return "", err
		}
	}
	return vault, tx.Commit()
}

type syncBindingState struct {
	device, config, bound, sequence, rustSealed, join string
	pendingTransition, used                           bool
	firstQueued, lastQueued, queued                   uint64
}

func readSyncBinding(ctx context.Context, tx *sql.Tx, key string) (syncBindingState, error) {
	var state syncBindingState
	clock, err := writeClock(ctx, tx)
	if err != nil {
		return state, err
	}
	state.device = clock.Device()
	err = tx.QueryRowContext(ctx, `SELECT
		coalesce((SELECT value FROM meta WHERE key='sync'),''),
		coalesce((SELECT value FROM meta WHERE key=?),''),
		coalesce((SELECT value FROM meta WHERE key='own_seq'),'0'),
		coalesce((SELECT value FROM meta WHERE key='sealed_vault'),''),
		coalesce((SELECT value FROM meta WHERE key='go_file_join'),''),
		EXISTS(SELECT 1 FROM meta WHERE key IN ('clear_files','replace_remote','force_snapshot')),
		EXISTS(SELECT 1 FROM peers) OR EXISTS(SELECT 1 FROM meta WHERE key='sync_ok'
			OR (key='own_seq' AND value<>'0')),
		coalesce(min(seq),0),coalesce(max(seq),0),count(*) FROM outbox`, key,
	).Scan(&state.config, &state.bound, &state.sequence, &state.rustSealed, &state.join,
		&state.pendingTransition, &state.used, &state.firstQueued, &state.lastQueued, &state.queued)
	return state, err
}

func checkSyncHistory(remote syncFiles, device string, acked, ownSeq uint64, joining bool) error {
	found := joining && acked == 0
	for _, dir := range []string{"lists/log", "lists/snap"} {
		names, err := remote.List(dir)
		if err != nil {
			return err
		}
		for _, name := range names {
			peer, seq, ok := parseFolderBatchName(name)
			if joining && ownSeq == 0 {
				peer, _, ok = parseFolderBatchName(logNameFromMarker(name))
				if ok && peer == device {
					return errors.New("storage already contains this device's history")
				}
				continue
			}
			if !ok || peer != device {
				continue
			}
			if seq > ownSeq || (dir == "lists/snap" && seq > acked) {
				return errors.New("folder contains newer local history than the database")
			}
			if seq != acked {
				continue
			}
			data, err := remote.Get(dir+"/"+name, folderBatchLimit)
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
	return readFolderFileBody(file, name, limit)
}

func readFolderFileBody(file *os.File, name string, limit int64) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(file, limit+1))
	if int64(len(data)) > limit {
		return nil, fmt.Errorf("folder file %q exceeds %d bytes", name, limit)
	}
	return data, err
}

func (folder folderSyncFiles) Put(target string, body []byte, replace bool, beforePublish func() error) error {
	verify := func(source io.Reader) error {
		existing, err := io.ReadAll(io.LimitReader(source, int64(len(body))+1))
		if err != nil {
			return err
		}
		if !bytes.Equal(existing, body) {
			return fmt.Errorf("different log already exists: %w", fs.ErrExist)
		}
		return nil
	}
	_, err := folder.publish(target, bytes.NewReader(body), replace, nil, verify, beforePublish)
	return err
}

func (folder folderSyncFiles) PutStream(name string, source io.ReaderAt, size int64, verify func(io.Reader) error, beforePublish func() error) (bool, error) {
	return folder.publish(name, io.NewSectionReader(source, 0, size), false, verify, verify, beforePublish)
}

func (folder folderSyncFiles) publish(target string, source io.Reader, replace bool, verifyStaged, verifyExisting func(io.Reader) error, beforePublish func() error) (bool, error) {
	parent := path.Dir(target)
	if err := folder.MkdirAll(parent, 0700); err != nil {
		return false, err
	}
	part := parent + "/.lists-" + rand.Text() + ".part"
	file, err := folder.OpenFile(part, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return false, err
	}
	defer folder.Remove(part)
	_, err = io.Copy(file, source)
	if err == nil {
		err = file.Sync()
	}
	if err := errors.Join(err, file.Close()); err != nil {
		return false, err
	}
	if verifyStaged != nil {
		if err := folder.verifyFile(part, verifyStaged); err != nil {
			return false, err
		}
	}
	if err := beforePublish(); err != nil {
		return false, err
	}
	// Snapshots can be rewritten at the same sequence; logs are immutable.
	if replace {
		if err := folder.Rename(part, target); err != nil {
			return false, err
		}
	} else if err := folder.Link(part, target); err != nil {
		if !errors.Is(err, fs.ErrExist) {
			return false, err
		}
		if err := folder.verifyFile(target, verifyExisting); err != nil {
			return false, err
		}
		return false, folder.SyncDir(parent)
	}
	return true, folder.SyncDir(parent)
}

func (folder folderSyncFiles) verifyFile(name string, verify func(io.Reader) error) error {
	file, err := folder.OpenRead(name)
	if err != nil {
		return err
	}
	return errors.Join(verify(file), file.Close())
}

func syncFolderDirectory(folder *os.Root, path string) error {
	dir, err := folder.Open(path)
	if err != nil {
		return err
	}
	return errors.Join(dir.Sync(), dir.Close())
}
