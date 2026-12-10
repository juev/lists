package main

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"io"
	"io/fs"
	"os"
	"path"
	"strings"
	"time"

	"github.com/juev/lists/web/internal/syncseal"
	"github.com/juev/lists/web/internal/webdav"
)

type streamSyncFiles interface {
	syncFiles
	OpenRead(name string) (io.ReadCloser, error)
	PutStream(name string, source io.ReaderAt, size int64, verify func(io.Reader) error, beforePublish func() error) (bool, error)
	removeBlob(name string) error
}

type sealedSyncFiles struct {
	streamSyncFiles
	header []byte
	keys   *syncseal.Keys
}

// openSealedFolder and openSealedWebDAV continue stores already joined to an
// encrypted vault by Rust. No encryption transition is attempted here.
func openSealedFolder(ctx context.Context, db *sql.DB, folder *os.Root, passphrase string) (*sealedSyncFiles, error) {
	return openSealedSync(ctx, db, folderSyncFiles{folder}, "folder", passphrase, folderBindingMatch(folder))
}

func openSealedWebDAV(ctx context.Context, db *sql.DB, address, user, password, passphrase string) (*sealedSyncFiles, error) {
	remote, err := webdav.Open(ctx, address, user, password)
	if err != nil {
		return nil, err
	}
	return openSealedSync(ctx, db, webDAVBlobFiles{remote}, "webdav", passphrase, webDAVBindingMatch(remote))
}

const sealedVaultPath = "lists/vault.json"

func openSealedSync(ctx context.Context, db *sql.DB, remote streamSyncFiles, kind, passphrase string, matches func(storedSyncConfig) (bool, error)) (*sealedSyncFiles, error) {
	view := &sealedSyncFiles{streamSyncFiles: remote}
	_, err := bindSyncStorage(ctx, db, view, kind, true, matches, func(syncBindingState) (string, error) {
		header, err := remote.Get(sealedVaultPath, 4096)
		if err != nil {
			return "", err
		}
		id, keys, err := syncseal.OpenVault(header, passphrase)
		if err != nil {
			return "", err
		}
		view.header, view.keys = header, keys
		return id, nil
	})
	if err != nil {
		return nil, err
	}
	return view, nil
}

func (s *sealedSyncFiles) checkVault() error {
	data, err := s.streamSyncFiles.Get(sealedVaultPath, 4096)
	if err != nil {
		return err
	}
	if !bytes.Equal(data, s.header) {
		return errors.New("encrypted vault metadata changed during sync")
	}
	return nil
}

func (s *sealedSyncFiles) exchangeRegisters(ctx context.Context, db *sql.DB, now time.Time) (registerSyncReport, error) {
	return exchangeRegisters(ctx, db, s, now, s.checkVault)
}

func (s *sealedSyncFiles) exchangeBlobs(ctx context.Context, db *sql.DB, local *os.Root, maxFile uint64) (syncBlobReport, error) {
	return exchangeSyncBlobs(ctx, db, local, s, maxFile, s.checkVault, nil)
}

func syncMarker(name string) bool {
	return strings.HasPrefix(name, "lists/log/") && strings.HasSuffix(name, ".snap")
}

func (s *sealedSyncFiles) Get(name string, limit int64) ([]byte, error) {
	if syncMarker(name) {
		return s.streamSyncFiles.Get(name, limit)
	}
	wireLimit, err := syncseal.CipherSize(limit)
	if err != nil {
		return nil, err
	}
	data, err := s.streamSyncFiles.Get(name, wireLimit)
	if err != nil {
		return nil, err
	}
	plain, err := io.ReadAll(s.keys.Decrypt(name, bytes.NewReader(data)))
	if err != nil {
		return nil, err
	}
	if int64(len(plain)) > limit {
		return nil, errors.New("sealed file exceeds size limit")
	}
	return plain, nil
}

func (s *sealedSyncFiles) Put(name string, body []byte, replace bool, beforePublish func() error) error {
	if syncMarker(name) {
		return s.streamSyncFiles.Put(name, body, replace, beforePublish)
	}
	if !replace {
		stored, err := s.Get(name, int64(len(body)))
		switch {
		case errors.Is(err, fs.ErrNotExist):
		case err != nil:
			return err
		case !bytes.Equal(stored, body):
			return errors.New("different sealed object already exists")
		default:
			return beforePublish()
		}
	}
	data, err := io.ReadAll(s.keys.Encrypt(name, bytes.NewReader(body)))
	if err != nil {
		return err
	}
	return s.streamSyncFiles.Put(name, data, replace, beforePublish)
}

func (s *sealedSyncFiles) openBlob(name string) (io.ReadCloser, error) {
	body, err := s.streamSyncFiles.OpenRead(s.physicalBlob(name))
	if err != nil {
		return nil, err
	}
	return struct {
		io.Reader
		io.Closer
	}{s.keys.Decrypt(name, body), body}, nil
}

func (s *sealedSyncFiles) uploadBlob(ctx context.Context, name, digest string, source *os.File, checkBinding func() error) (bool, error) {
	info, err := source.Stat()
	if err != nil {
		return false, err
	}
	size := info.Size()
	wireSize, err := syncseal.CipherSize(size)
	if err != nil {
		return false, err
	}
	// Only ciphertext is spooled; a transport retry reads the same bytes.
	ciphertext, err := os.CreateTemp("", "lists-sealed-*")
	if err != nil {
		return false, err
	}
	defer os.Remove(ciphertext.Name())
	defer ciphertext.Close()
	plaintext := syncBlobReader{ctx, io.NewSectionReader(source, 0, size)}
	n, err := io.Copy(ciphertext, s.keys.Encrypt(name, plaintext))
	if err != nil {
		return false, err
	}
	if n != wireSize {
		return false, errors.New("attachment size changed during sealing")
	}
	verify := func(body io.Reader) error {
		return verifySyncBlobSize(ctx, s.keys.Decrypt(name, body), digest, size)
	}
	return s.streamSyncFiles.PutStream(s.physicalBlob(name), ciphertext, wireSize, verify, checkBinding)
}

func (s *sealedSyncFiles) removeBlob(name string) error {
	return s.streamSyncFiles.removeBlob(s.physicalBlob(name))
}

func (s *sealedSyncFiles) physicalBlob(name string) string {
	hidden := s.keys.BlobName(path.Base(name))
	return "lists/blobs/" + hidden[:2] + "/" + hidden
}
