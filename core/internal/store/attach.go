package store

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"math"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

var errFileLimit = errors.New("attachment exceeds file limit")

func RemoveAttachment(ctx context.Context, db *sql.DB, id string, now time.Time) error {
	return writeUndoTransaction(ctx, db, func(tx *sql.Tx, step *undoStep) error {
		clock, err := loadWriteClock(ctx, tx)
		if err != nil {
			return err
		}
		if err := writeNotedFields(ctx, tx, clock, now, "attachment", id, []taskField{{"deleted", true}}, step); err != nil {
			return err
		}
		return materializeEntity(ctx, tx, "attachment", id)
	})
}

func AddAttachment(ctx context.Context, db *sql.DB, root *os.Root, task, source, name string, now time.Time) (string, error) {
	info, err := os.Stat(source)
	if err != nil || !info.Mode().IsRegular() {
		return "", errors.New("attachment source is not a readable regular file")
	}
	in, err := os.Open(source)
	if err != nil {
		return "", errors.New("cannot open attachment source")
	}
	defer in.Close()
	info, err = in.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return "", errors.New("attachment source is not a readable regular file")
	}
	var fileLimit, taskLimit sql.NullString
	if err := db.QueryRowContext(ctx, `SELECT
		(SELECT value FROM meta WHERE key='max_file_bytes'),
		(SELECT value FROM meta WHERE key='max_task_bytes')`).Scan(&fileLimit, &taskLimit); err != nil {
		return "", err
	}
	limit := func(value sql.NullString, fallback uint64) uint64 {
		if n, err := strconv.ParseUint(value.String, 10, 64); err == nil {
			return n
		}
		return fallback
	}
	maxFile, maxTask := limit(fileLimit, 512<<20), limit(taskLimit, 2<<30)
	if maxFile != 0 && uint64(info.Size()) > maxFile {
		return "", errFileLimit
	}
	if err := checkAttachmentTask(db.QueryRowContext(ctx, attachmentTaskQuery, task), uint64(info.Size()), maxTask); err != nil {
		return "", err
	}
	blobs, err := root.OpenRoot("blobs")
	if err != nil {
		return "", err
	}
	defer blobs.Close()
	id := newTaskID(now)
	part := ".upload-" + id + ".part"
	size, digest, err := stageAttachmentBlob(blobs, part, in, maxFile)
	if err != nil {
		return "", err
	}
	defer blobs.Remove(part)
	if strings.TrimSpace(name) == "" {
		name = strings.ToValidUTF8(filepath.Base(source), "\uFFFD")
	}
	mime := attachmentMIME(name)
	err = writeUndoTransaction(ctx, db, func(tx *sql.Tx, step *undoStep) error {
		if err := checkAttachmentTask(tx.QueryRowContext(ctx, attachmentTaskQuery, task), uint64(size), maxTask); err != nil {
			return err
		}
		clock, err := loadWriteClock(ctx, tx)
		if err != nil {
			return err
		}
		fields := []taskField{{"task", task}, {"name", name}, {"mime", mime}, {"size", size}, {"sha256", digest}}
		if err := writeNotedFields(ctx, tx, clock, now, "attachment", id, fields, step); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO attachments (id,task_id,name,mime,size,sha256) VALUES (?,?,?,?,?,?)`, id, task, name, mime, size, digest); err != nil {
			return err
		}
		return publishAttachmentBlob(blobs, part, digest, size)
	})
	if err != nil {
		return "", err
	}
	return id, nil
}

func stageAttachmentBlob(blobs *os.Root, part string, in io.Reader, maxFile uint64) (int64, string, error) {
	out, err := blobs.OpenFile(part, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return 0, "", err
	}
	h := sha256.New()
	cap := uint64(math.MaxInt64 - 1)
	if maxFile != 0 {
		cap = min(cap, maxFile)
	}
	size, err := io.Copy(io.MultiWriter(out, h), io.LimitReader(in, int64(cap)+1))
	if uint64(size) > cap {
		err = errFileLimit
	}
	if err == nil {
		err = out.Sync()
	}
	if err := errors.Join(err, out.Close()); err != nil {
		return 0, "", errors.Join(err, blobs.Remove(part))
	}
	return size, fmt.Sprintf("%x", h.Sum(nil)), nil
}

func publishAttachmentBlob(blobs *os.Root, part, digest string, size int64) error {
	if err := blobs.Link(part, digest); errors.Is(err, fs.ErrExist) {
		existing, err := openBlob(blobs, digest)
		if err != nil {
			return err
		}
		h := sha256.New()
		n, err := io.Copy(h, io.LimitReader(existing, size+1))
		if err := errors.Join(err, existing.Close()); err != nil {
			return err
		}
		if n != size || fmt.Sprintf("%x", h.Sum(nil)) != digest {
			return errors.New("existing attachment blob does not match its digest")
		}
	} else if err != nil {
		return err
	}
	// Persist the name before committing its reference; a failed commit can leave an orphan, not a dangling reference.
	dir, err := blobs.Open(".")
	if err != nil {
		return err
	}
	return errors.Join(dir.Sync(), dir.Close())
}

const attachmentTaskQuery = `SELECT EXISTS (SELECT 1 FROM tasks p WHERE p.id=t.eff_parent AND p.project=0),
	coalesce((SELECT sum(size) FROM attachments WHERE task_id=t.id AND deleted=0),0)
	FROM tasks t WHERE t.id=? AND t.purged=0`

func checkAttachmentTask(row *sql.Row, size, limit uint64) error {
	var subtask bool
	var used int64
	if err := row.Scan(&subtask, &used); err != nil {
		return err
	}
	if subtask {
		return errors.New("a subtask has a title only")
	}
	total := uint64(max(0, used))
	if limit != 0 && (total > limit || size > limit-total) {
		return errors.New("attachment exceeds task limit")
	}
	return nil
}
