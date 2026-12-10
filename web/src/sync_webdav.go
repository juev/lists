package main

import (
	"context"
	"database/sql"
	"errors"
	"io"
	"math"
	"os"
	"time"

	"github.com/juev/lists/web/internal/webdav"
)

// exchangePlainWebDAVRegisters continues a Rust store on its configured WebDAV vault.
func exchangePlainWebDAVRegisters(ctx context.Context, db *sql.DB, address, user, password string, now time.Time) (registerSyncReport, error) {
	remote, vault, err := openPlainWebDAVBinding(ctx, db, address, user, password)
	if err != nil {
		return registerSyncReport{}, err
	}
	return exchangePlainRegisters(ctx, db, remote, vault, now)
}

func exchangePlainWebDAVBlobs(ctx context.Context, db *sql.DB, local *os.Root, address, user, password string, maxFile uint64) (syncBlobReport, error) {
	remote, vault, err := openPlainWebDAVBinding(ctx, db, address, user, password)
	if err != nil {
		return syncBlobReport{}, err
	}
	return exchangePlainBlobs(ctx, db, local, webDAVBlobFiles{remote}, maxFile, func() error { return verifyPlainVault(remote, vault) })
}

func openPlainWebDAVBinding(ctx context.Context, db *sql.DB, address, user, password string) (*webdav.Store, string, error) {
	remote, err := webdav.Open(ctx, address, user, password)
	if err != nil {
		return nil, "", err
	}
	vault, err := openPlainSyncBinding(ctx, db, remote, "webdav", func(config storedSyncConfig) (bool, error) {
		return remote.Matches(config.URL, config.User), nil
	})
	return remote, vault, err
}

type webDAVBlobFiles struct{ *webdav.Store }

func (s webDAVBlobFiles) openBlob(name string) (io.ReadCloser, error) {
	return s.OpenRead(name)
}

func (s webDAVBlobFiles) uploadBlob(ctx context.Context, name, digest string, source *os.File, checkBinding func() error) (bool, error) {
	info, err := source.Stat()
	if err != nil {
		return false, err
	}
	size := info.Size()
	if size == math.MaxInt64 {
		return false, errors.New("attachment size cannot be verified")
	}
	verify := func(body io.Reader) error {
		// In particular, verify an empty blob without reading an unlimited response.
		limited := &io.LimitedReader{R: body, N: size + 1}
		if err := verifySyncBlob(ctx, io.Discard, limited, digest, uint64(size)); err != nil {
			return err
		}
		if limited.N != 1 {
			return errors.New("WebDAV attachment differs from its upload size")
		}
		return nil
	}
	return s.PutStream(name, source, size, verify, checkBinding)
}

func (s webDAVBlobFiles) removeBlob(name string) error {
	return s.Remove(name)
}
