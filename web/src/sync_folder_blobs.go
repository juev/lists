package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"math"
	"os"
	"path"
	"time"

	"github.com/juev/lists/web/internal/store"
)

type folderBlobReport struct {
	Uploaded, Downloaded, Waiting int
	Problems                      []error
}

type folderWantedBlob struct {
	digest, goneStamp string
	uploaded          bool
}

const neededFolderBlobs = `SELECT a.sha256 FROM attachments a WHERE a.deleted=0
	AND NOT EXISTS(SELECT 1 FROM tasks t WHERE t.id=a.task_id AND t.purged=1)`

// exchangePlainFolderBlobs transfers content after the field pass. Its caller
// serializes blob passes; field passes may continue while bytes are moving.
func exchangePlainFolderBlobs(ctx context.Context, db *sql.DB, local, folder *os.Root, maxFile uint64) (folderBlobReport, error) {
	var report folderBlobReport
	vault, err := openPlainFolderBinding(ctx, db, folder)
	if err != nil {
		return report, err
	}
	blobs, err := attachmentBlobs(local)
	if err != nil {
		return report, err
	}
	defer blobs.Close()
	wanted, err := listFolderWantedBlobs(ctx, db)
	if err != nil {
		return report, err
	}
	checkBinding := func() error {
		if err := verifyPlainFolderVault(folder, vault); err != nil {
			return err
		}
		return checkBlobBinding(local, blobs)
	}
	for _, blob := range wanted {
		if err := ctx.Err(); err != nil {
			return report, err
		}
		uploaded, downloaded, err := transferFolderBlob(ctx, blobs, folder, blob, maxFile, checkBinding)
		if err != nil {
			report.Waiting++
			if !errors.Is(err, fs.ErrNotExist) {
				report.Problems = append(report.Problems, fmt.Errorf("attachment %s: %w", blob.digest[:12], err))
			}
			continue
		}
		if uploaded {
			report.Uploaded++
		}
		if downloaded {
			report.Downloaded++
		}
		if blob.uploaded && !downloaded {
			continue
		}
		// If a field pass merged a newer S48 removal while we were copying,
		// it has invalidated this observation. Let the next pass check again.
		result, err := db.ExecContext(ctx, `INSERT INTO blobs_uploaded(sha256)
			SELECT ? WHERE coalesce((SELECT stamp FROM fields WHERE kind='blob' AND id=? AND field='gone'),'')=?
			ON CONFLICT(sha256) DO UPDATE SET sha256=excluded.sha256`, blob.digest, blob.digest, blob.goneStamp)
		if err != nil {
			return report, err
		}
		n, err := result.RowsAffected()
		if err != nil {
			return report, err
		}
		if n == 0 {
			report.Waiting++
		}
	}
	problems, err := prunePlainFolderBlobs(ctx, db, blobs, folder, time.Now(), checkBinding)
	report.Problems = append(report.Problems, problems...)
	return report, err
}

func listFolderWantedBlobs(ctx context.Context, db *sql.DB) ([]folderWantedBlob, error) {
	rows, err := db.QueryContext(ctx, `SELECT DISTINCT a.sha256,
		coalesce((SELECT stamp FROM fields WHERE kind='blob' AND id=a.sha256 AND field='gone'),''),
		EXISTS(SELECT 1 FROM blobs_uploaded b WHERE b.sha256=a.sha256)
		FROM (`+neededFolderBlobs+`) a ORDER BY a.sha256`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var wanted []folderWantedBlob
	for rows.Next() {
		var blob folderWantedBlob
		if err := rows.Scan(&blob.digest, &blob.goneStamp, &blob.uploaded); err != nil {
			return nil, err
		}
		if store.ValidBlobDigest(blob.digest) {
			wanted = append(wanted, blob)
		}
	}
	return wanted, rows.Err()
}

func transferFolderBlob(ctx context.Context, local, remote *os.Root, blob folderWantedBlob, maxFile uint64, checkBinding func() error) (uploaded, downloaded bool, err error) {
	digest := blob.digest
	remoteName := "lists/blobs/" + digest[:2] + "/" + digest
	file, err := openPinnedRegular(local, digest)
	if errors.Is(err, fs.ErrNotExist) {
		file, err := openPinnedRegular(remote, remoteName)
		if err != nil {
			return false, false, err
		}
		defer file.Close()
		downloaded, err = copyFolderBlob(ctx, local, digest, digest, file, maxFile, checkBinding)
		return false, downloaded, err
	}
	if err != nil {
		return false, false, err
	}
	defer file.Close()
	if blob.uploaded {
		return false, false, nil
	}
	uploaded, err = copyFolderBlob(ctx, remote, remoteName, digest, file, 0, checkBinding)
	return uploaded, false, err
}

func copyFolderBlob(ctx context.Context, root *os.Root, name, digest string, source io.Reader, limit uint64, checkBinding func() error) (bool, error) {
	dir := path.Dir(name)
	if err := root.MkdirAll(dir, 0700); err != nil {
		return false, err
	}
	part := path.Join(dir, ".lists-"+rand.Text()+".part")
	staged, err := root.OpenFile(part, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return false, err
	}
	defer root.Remove(part)
	err = verifyFolderBlob(ctx, staged, source, digest, limit)
	if err == nil {
		err = staged.Sync()
	}
	if err := errors.Join(err, staged.Close()); err != nil {
		return false, err
	}
	if err := checkBinding(); err != nil {
		return false, err
	}
	err = root.Link(part, name)
	created := err == nil
	if errors.Is(err, fs.ErrExist) {
		current, err := openPinnedRegular(root, name)
		if err != nil {
			return false, err
		}
		if err := errors.Join(verifyFolderBlob(ctx, io.Discard, current, digest, limit), current.Close()); err != nil {
			return false, err
		}
	} else if err != nil {
		return false, err
	}
	return created, syncFolderDirectory(root, dir)
}

type folderBlobReader struct {
	ctx context.Context
	io.Reader
}

func (r folderBlobReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.Reader.Read(p)
}

func verifyFolderBlob(ctx context.Context, dest io.Writer, source io.Reader, digest string, limit uint64) error {
	if limit != 0 && limit < math.MaxInt64 {
		source = io.LimitReader(source, int64(limit)+1)
	}
	hash := sha256.New()
	n, err := io.CopyBuffer(io.MultiWriter(dest, hash), folderBlobReader{ctx, source}, make([]byte, 64*1024))
	if err != nil {
		return err
	}
	if limit != 0 && uint64(n) > limit {
		return errors.New("attachment exceeds the file limit")
	}
	if hex.EncodeToString(hash.Sum(nil)) != digest {
		return errors.New("attachment content does not match its SHA-256")
	}
	return nil
}
