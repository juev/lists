package store

import (
	"context"
	"database/sql"
	"encoding/hex"
	"errors"
	"io"
	"math"
	"os"
	"path"

	"github.com/juev/lists/core/internal/folder"
	"github.com/juev/lists/core/internal/webdav"
)

type blobPublisher interface {
	registerRemote
	PublishStream(string, int64, func() io.Reader, func(string) error) (bool, error)
}

func ExchangeSealedFolderAttachments(ctx context.Context, db *sql.DB, local *os.Root, remote folder.Store, passphrase string) (AttachmentReport, error) {
	return exchangeSealedAttachments(ctx, db, local, remote, passphrase, int64(math.MaxUint32)*sealChunk,
		func(name string) (io.ReadCloser, error) { return openBlob(remote.Root, name) })
}

func ExchangeSealedWebDAVAttachments(ctx context.Context, db *sql.DB, local *os.Root, remote *webdav.Store, passphrase string) (AttachmentReport, error) {
	const available = (512 << 20) - int64(sealHeader)
	const full = sealChunk + sealTag
	// A whole last chunk fits without a separate empty frame.
	const ceiling = available/full*sealChunk + available%full - sealTag
	return exchangeSealedAttachments(ctx, db, local, remote, passphrase, ceiling, remote.OpenRead)
}

func exchangeSealedAttachments(ctx context.Context, db *sql.DB, local *os.Root, remote blobPublisher, passphrase string, ceiling int64,
	open func(string) (io.ReadCloser, error)) (AttachmentReport, error) {
	s, err := openSealedVault(remote, passphrase)
	if err != nil {
		return AttachmentReport{}, err
	}
	physical := func(digest string) string {
		hidden := hex.EncodeToString(sealedMAC(s.blobKey, digest))
		return "lists/blobs/" + hidden[:2] + "/" + hidden
	}
	return exchangeAttachments(ctx, db, local, s, ceiling, func(name string) (io.ReadCloser, error) {
		body, err := open(physical(path.Base(name)))
		if err != nil {
			return nil, err
		}
		return struct {
			io.Reader
			io.Closer
		}{newSealStream(s.key, name, body, true), body}, nil
	}, func(in *os.File, name, digest string, limit int64, checkVault func() error) (bool, error) {
		info, err := in.Stat()
		if err != nil {
			return false, err
		}
		size := info.Size()
		if size > limit {
			return false, ErrFileLimit
		}
		sealedSize := int64(sealHeader) + size + sealTag*max(1, (size+sealChunk-1)/sealChunk)
		check := func(nameOnRemote string) error {
			body, err := open(nameOnRemote)
			if err != nil {
				return err
			}
			return errors.Join(verifyBlob(io.Discard, newSealStream(s.key, name, body, true), digest, limit), body.Close())
		}
		target := physical(digest)
		published, err := remote.PublishStream(target, sealedSize, func() io.Reader {
			return newSealStream(s.key, name, io.NewSectionReader(in, 0, size), false)
		}, func(staged string) error {
			if err := check(staged); err != nil {
				return err
			}
			return checkVault()
		})
		if err != nil {
			return false, err
		}
		return published, check(target)
	})
}
