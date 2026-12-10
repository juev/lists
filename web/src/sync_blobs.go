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
	"sync"
	"time"

	"github.com/juev/lists/web/internal/store"
)

var errSyncBlobHash = errors.New("attachment content does not match its SHA-256")

type syncBlobReport struct {
	Uploaded, Downloaded, Waiting int
	Problems                      []error
}

type wantedSyncBlob struct {
	digest, goneStamp string
	uploaded          bool
}

const neededSyncBlobs = `SELECT a.sha256 FROM attachments a WHERE a.deleted=0
	AND NOT EXISTS(SELECT 1 FROM tasks t WHERE t.id=a.task_id AND t.purged=1)`

type syncBlobFiles interface {
	openBlob(name string) (io.ReadCloser, error)
	uploadBlob(ctx context.Context, name, digest string, source *os.File, checkBinding func() error) (bool, error)
	removeBlob(name string) error
}

func (s folderSyncFiles) openBlob(name string) (io.ReadCloser, error) {
	return openPinnedRegular(s.Root, name)
}

func (s folderSyncFiles) uploadBlob(ctx context.Context, name, digest string, source *os.File, checkBinding func() error) (bool, error) {
	return copySyncBlob(ctx, s.Root, name, digest, source, 0, checkBinding)
}

func (s folderSyncFiles) removeBlob(name string) error {
	return removeFolderBlob(s.Root, name)
}

func exchangePlainFolderBlobs(ctx context.Context, db *sql.DB, local, folder *os.Root, maxFile uint64) (syncBlobReport, error) {
	vault, err := openPlainFolderBinding(ctx, db, folder)
	if err != nil {
		return syncBlobReport{}, err
	}
	remote := folderSyncFiles{folder}
	return exchangeSyncBlobs(ctx, db, local, remote, maxFile, func() error { return verifyPlainVault(remote, vault) }, nil)
}

// exchangeSyncBlobs transfers content after the field pass. Its caller
// serializes blob passes; field passes may continue while bytes are moving.
func exchangeSyncBlobs(ctx context.Context, db *sql.DB, local *os.Root, remote syncBlobFiles, maxFile uint64, checkVault func() error, pruning *sync.RWMutex) (syncBlobReport, error) {
	var report syncBlobReport
	blobs, err := attachmentBlobs(local)
	if err != nil {
		return report, err
	}
	defer blobs.Close()
	wanted, err := listWantedSyncBlobs(ctx, db)
	if err != nil {
		return report, err
	}
	checkBinding := func() error {
		if err := checkVault(); err != nil {
			return err
		}
		return checkBlobBinding(local, blobs)
	}
	for _, blob := range wanted {
		if err := ctx.Err(); err != nil {
			return report, err
		}
		uploaded, downloaded, err := transferSyncBlob(ctx, blobs, remote, blob, maxFile, checkBinding)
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
		acknowledged, err := acknowledgeSyncBlob(ctx, db, blob.digest, blob.goneStamp)
		if err != nil {
			return report, err
		}
		if !acknowledged {
			report.Waiting++
		}
	}
	if pruning != nil {
		pruning.Lock()
		defer pruning.Unlock()
	}
	problems, err := pruneSyncBlobs(ctx, db, blobs, remote, time.Now(), checkBinding)
	report.Problems = append(report.Problems, problems...)
	return report, err
}

func acknowledgeSyncBlob(ctx context.Context, db *sql.DB, digest, goneStamp string) (bool, error) {
	// A newer S48 removal invalidates an observation made while copying.
	result, err := db.ExecContext(ctx, `INSERT INTO blobs_uploaded(sha256)
		SELECT ? WHERE coalesce((SELECT stamp FROM fields WHERE kind='blob' AND id=? AND field='gone'),'')=?
		ON CONFLICT(sha256) DO UPDATE SET sha256=excluded.sha256`, digest, digest, goneStamp)
	if err != nil {
		return false, err
	}
	n, err := result.RowsAffected()
	return n != 0, err
}

func listWantedSyncBlobs(ctx context.Context, db *sql.DB) ([]wantedSyncBlob, error) {
	rows, err := db.QueryContext(ctx, `SELECT DISTINCT a.sha256,
		coalesce((SELECT stamp FROM fields WHERE kind='blob' AND id=a.sha256 AND field='gone'),''),
		EXISTS(SELECT 1 FROM blobs_uploaded b WHERE b.sha256=a.sha256)
		FROM (`+neededSyncBlobs+`) a ORDER BY a.sha256`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var wanted []wantedSyncBlob
	for rows.Next() {
		var blob wantedSyncBlob
		if err := rows.Scan(&blob.digest, &blob.goneStamp, &blob.uploaded); err != nil {
			return nil, err
		}
		if store.ValidBlobDigest(blob.digest) {
			wanted = append(wanted, blob)
		}
	}
	return wanted, rows.Err()
}

func transferSyncBlob(ctx context.Context, local *os.Root, remote syncBlobFiles, blob wantedSyncBlob, maxFile uint64, checkBinding func() error) (uploaded, downloaded bool, err error) {
	digest := blob.digest
	file, err := openPinnedRegular(local, digest)
	if errors.Is(err, fs.ErrNotExist) {
		downloaded, err = downloadSyncBlob(ctx, local, remote, digest, maxFile, checkBinding)
		return false, downloaded, err
	}
	if err != nil {
		return false, false, err
	}
	defer file.Close()
	if blob.uploaded {
		return false, false, nil
	}
	remoteName := "lists/blobs/" + digest[:2] + "/" + digest
	uploaded, err = remote.uploadBlob(ctx, remoteName, digest, file, checkBinding)
	return uploaded, false, err
}

func downloadSyncBlob(ctx context.Context, local *os.Root, remote syncBlobFiles, digest string, maxFile uint64, checkBinding func() error) (bool, error) {
	file, err := remote.openBlob("lists/blobs/" + digest[:2] + "/" + digest)
	if err != nil {
		return false, err
	}
	defer file.Close()
	return copySyncBlob(ctx, local, digest, digest, file, maxFile, checkBinding)
}

func copySyncBlob(ctx context.Context, root *os.Root, name, digest string, source io.Reader, limit uint64, checkBinding func() error) (bool, error) {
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
	err = verifySyncBlob(ctx, staged, source, digest, limit)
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
		if err := errors.Join(verifySyncBlob(ctx, io.Discard, current, digest, limit), current.Close()); err != nil {
			return false, err
		}
	} else if err != nil {
		return false, err
	}
	return created, syncFolderDirectory(root, dir)
}

type syncBlobReader struct {
	ctx context.Context
	io.Reader
}

func (r syncBlobReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.Reader.Read(p)
}

func verifySyncBlob(ctx context.Context, dest io.Writer, source io.Reader, digest string, limit uint64) error {
	if limit != 0 && limit < math.MaxInt64 {
		source = io.LimitReader(source, int64(limit)+1)
	}
	hash := sha256.New()
	n, err := io.CopyBuffer(io.MultiWriter(dest, hash), syncBlobReader{ctx, source}, make([]byte, 64*1024))
	if err != nil {
		return err
	}
	if limit != 0 && uint64(n) > limit {
		return errors.New("attachment exceeds the file limit")
	}
	if hex.EncodeToString(hash.Sum(nil)) != digest {
		return errSyncBlobHash
	}
	return nil
}

func verifySyncBlobSize(ctx context.Context, source io.Reader, digest string, size int64) error {
	// In particular, verify an empty blob without reading an unlimited response.
	limited := &io.LimitedReader{R: source, N: size + 1}
	if err := verifySyncBlob(ctx, io.Discard, limited, digest, uint64(size)); err != nil {
		return err
	}
	if limited.N != 1 {
		return errors.New("attachment differs from its upload size")
	}
	return nil
}
