package store

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"math"
	"os"
	"path"
	"strconv"

	"github.com/juev/lists/core/internal/folder"
	"github.com/juev/lists/core/internal/webdav"
)

type AttachmentReport struct{ Uploaded, Downloaded, Waiting int }

// ExchangeFolderAttachments transfers content after the register pass.
func ExchangeFolderAttachments(ctx context.Context, db *sql.DB, local *os.Root, remote folder.Store) (AttachmentReport, error) {
	return exchangeAttachments(ctx, db, local, remote, math.MaxInt64-1,
		func(name string) (io.ReadCloser, error) { return openBlob(remote.Root, name) },
		func(in *os.File, name, digest string, limit int64, checkVault func() error) (bool, error) {
			return copyFolderBlob(in, remote.Root, name, digest, limit, checkVault)
		})
}

func ExchangeWebDAVAttachments(ctx context.Context, db *sql.DB, local *os.Root, remote *webdav.Store) (AttachmentReport, error) {
	return exchangeAttachments(ctx, db, local, remote, 512<<20, remote.OpenRead,
		func(in *os.File, name, digest string, limit int64, checkVault func() error) (bool, error) {
			info, err := in.Stat()
			if err != nil {
				return false, err
			}
			if info.Size() > limit {
				return false, errFileLimit
			}
			check := func(name string) error {
				body, err := remote.OpenRead(name)
				if err != nil {
					return err
				}
				return errors.Join(verifyBlob(io.Discard, body, digest, limit), body.Close())
			}
			published, err := remote.PublishStream(name, info.Size(), func() io.Reader { return io.NewSectionReader(in, 0, info.Size()) }, func(staged string) error {
				if err := check(staged); err != nil {
					return err
				}
				return checkVault()
			})
			if err != nil || published {
				return published, err
			}
			return false, check(name)
		})
}

func exchangeAttachments(ctx context.Context, db *sql.DB, local *os.Root, remote registerRemote, ceiling int64,
	download func(string) (io.ReadCloser, error), upload func(*os.File, string, string, int64, func() error) (bool, error)) (AttachmentReport, error) {
	var report AttachmentReport
	var bound, rawLimit string
	var configured bool
	if err := db.QueryRowContext(ctx, `SELECT
		coalesce((SELECT value FROM meta WHERE key='go_folder_vault'),''),
		coalesce((SELECT value FROM meta WHERE key='max_file_bytes'),''),
		EXISTS(SELECT 1 FROM meta WHERE key IN ('sync','sealed_vault'))`).Scan(&bound, &rawLimit, &configured); err != nil {
		return report, err
	}
	checkVault := func() error {
		vault, err := folderVault(remote)
		if err != nil {
			return err
		}
		if configured || bound != vault {
			return errors.New("folder does not match the bound Go sync state")
		}
		return nil
	}
	if err := checkVault(); err != nil {
		return report, err
	}
	limit, err := strconv.ParseUint(rawLimit, 10, 64)
	if err != nil {
		limit = 512 << 20
	}
	if limit == 0 || limit > uint64(ceiling) {
		limit = uint64(ceiling)
	}
	type blob struct {
		digest   string
		uploaded bool
	}
	rows, err := db.QueryContext(ctx, `SELECT DISTINCT a.sha256,
		EXISTS(SELECT 1 FROM blobs_uploaded b WHERE b.sha256=a.sha256)
		FROM attachments a JOIN tasks t ON t.id=a.task_id WHERE a.deleted=0 AND t.purged=0 ORDER BY a.sha256`)
	if err != nil {
		return report, err
	}
	defer rows.Close()
	var wanted []blob
	for rows.Next() {
		var b blob
		if err := rows.Scan(&b.digest, &b.uploaded); err != nil {
			return report, err
		}
		wanted = append(wanted, b)
	}
	if err := errors.Join(rows.Err(), rows.Close()); err != nil {
		return report, err
	}
	var failures error
	for _, b := range wanted {
		if err := ctx.Err(); err != nil {
			return report, errors.Join(failures, err)
		}
		localPath, err := blobPath(b.digest)
		if err != nil {
			continue
		}
		remotePath := "lists/blobs/" + b.digest[:2] + "/" + b.digest
		in, err := openBlob(local, localPath)
		if err == nil {
			if b.uploaded {
				in.Close()
				continue
			}
			published, putErr := upload(in, remotePath, b.digest, int64(limit), checkVault)
			err = errors.Join(putErr, in.Close())
			if err == nil && published {
				report.Uploaded++
			}
		} else if errors.Is(err, fs.ErrNotExist) {
			in, getErr := download(remotePath)
			if errors.Is(getErr, fs.ErrNotExist) {
				report.Waiting++
				continue
			}
			err = getErr
			if err == nil {
				published, copyErr := copyFolderBlob(in, local, localPath, b.digest, int64(limit), checkVault)
				err = errors.Join(copyErr, in.Close())
				if err == nil && published {
					report.Downloaded++
				}
			}
		}
		if err == nil {
			_, err = db.ExecContext(ctx, `INSERT OR IGNORE INTO blobs_uploaded(sha256) VALUES (?)`, b.digest)
		}
		if err != nil {
			report.Waiting++
			failures = errors.Join(failures, err)
		}
	}
	return report, failures
}

func verifyBlob(dst io.Writer, src io.Reader, digest string, limit int64) error {
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(dst, h), io.LimitReader(src, limit+1))
	if err != nil {
		return err
	}
	if n > limit {
		return errFileLimit
	}
	if fmt.Sprintf("%x", h.Sum(nil)) != digest {
		return errors.New("attachment content does not match its digest")
	}
	return nil
}

func copyFolderBlob(in io.Reader, root *os.Root, name, digest string, limit int64, checkVault func() error) (bool, error) {
	dir := path.Dir(name)
	if err := root.MkdirAll(dir, 0700); err != nil {
		return false, err
	}
	tmp := path.Join(dir, ".lists-"+rand.Text()+".part")
	out, err := root.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return false, err
	}
	defer root.Remove(tmp)
	if err := verifyBlob(out, in, digest, limit); err != nil {
		return false, errors.Join(err, out.Close())
	}
	if err := errors.Join(out.Sync(), out.Close()); err != nil {
		return false, err
	}
	if err := checkVault(); err != nil {
		return false, err
	}
	err = root.Link(tmp, name)
	published := err == nil
	if errors.Is(err, fs.ErrExist) {
		old, err := openBlob(root, name)
		if err != nil {
			return false, err
		}
		if err := errors.Join(verifyBlob(io.Discard, old, digest, limit), old.Close()); err != nil {
			return false, err
		}
	} else if err != nil {
		return false, err
	}
	parent, err := root.Open(dir)
	if err != nil {
		return false, err
	}
	return published, errors.Join(parent.Sync(), parent.Close())
}
