package main

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/juev/lists/web/internal/store"
)

// attachmentTooLargeError carries the reason a size limit refused an upload.
type attachmentTooLargeError struct{ msg string }

func (e attachmentTooLargeError) Error() string { return e.msg }

// uploadReadError separates a body that could not be read (400) from a
// storage failure (500).
type uploadReadError struct{ err error }

func (e uploadReadError) Error() string { return e.err.Error() }
func (e uploadReadError) Unwrap() error { return e.err }

var (
	errAttachmentSubtask = errors.New("invalid: a subtask has a title only")
	errAttachmentNotFile = errors.New("invalid: not a file")
)

// attachmentHeaderLen is how many leading bytes the R85 sniffing reads, as the
// Rust core does when it helps a nameless type.
const attachmentHeaderLen = 16

// serveUpload is the Rust-compatible POST /api/upload: the request body is the
// raw file, task and name come from the query, and the reply is the attachment.
func serveUpload(w http.ResponseWriter, r *http.Request, db *sql.DB, dir string) {
	limits, err := store.AttachmentLimits(r.Context(), db)
	if err != nil {
		apiError(w, http.StatusInternalServerError, "could not read attachment limits")
		return
	}
	q := r.URL.Query()
	task := q.Get("task")
	name := strings.NewReplacer("/", "_", "\\", "_").Replace(q.Get("name"))
	if name == "" {
		name = "file"
	}
	tmpDir, err := os.MkdirTemp("", "lists-upload-")
	if err != nil {
		apiError(w, http.StatusInternalServerError, "could not store attachment")
		return
	}
	defer os.RemoveAll(tmpDir)
	tmp := filepath.Join(tmpDir, "upload")
	// R140: the body goes to the disk as it arrives; only the limit can stop it.
	if err := saveUploadBody(r, tmp, limits.MaxFile); err != nil {
		var tooLarge attachmentTooLargeError
		var read uploadReadError
		switch {
		case errors.As(err, &tooLarge):
			apiError(w, http.StatusRequestEntityTooLarge, "too large: "+tooLarge.Error())
		case errors.As(err, &read):
			apiError(w, http.StatusBadRequest, read.Error())
		default:
			apiError(w, http.StatusInternalServerError, "could not store attachment")
		}
		return
	}
	added, err := addAttachment(r.Context(), db, dir, task, name, tmp, limits)
	if err != nil {
		var tooLarge attachmentTooLargeError
		switch {
		case errors.Is(err, sql.ErrNoRows):
			apiError(w, http.StatusNotFound, "not found: task "+task)
		case errors.Is(err, errAttachmentSubtask), errors.Is(err, errAttachmentNotFile):
			apiError(w, http.StatusBadRequest, err.Error())
		case errors.As(err, &tooLarge):
			apiError(w, http.StatusRequestEntityTooLarge, "too large: "+tooLarge.Error())
		default:
			apiError(w, http.StatusInternalServerError, "could not add attachment")
		}
		return
	}
	apiJSON(w, http.StatusOK, added)
}

// saveUploadBody writes the request body to path in pieces, so the file is
// never held in memory whole. Zero as the limit means no limit.
func saveUploadBody(r *http.Request, path string, limit uint64) error {
	if limit != 0 && r.ContentLength > 0 && uint64(r.ContentLength) > limit {
		return attachmentTooLargeError{"this server takes smaller files"}
	}
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	defer file.Close()
	buffer := make([]byte, 64*1024)
	var size uint64
	for {
		read, err := r.Body.Read(buffer)
		if read > 0 {
			size += uint64(read)
			if overAttachmentLimit(limit, size) {
				return attachmentTooLargeError{"this server takes smaller files"}
			}
			if _, err := file.Write(buffer[:read]); err != nil {
				return err
			}
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			return uploadReadError{err}
		}
	}
	return nil
}

func overAttachmentLimit(limit, amount uint64) bool {
	return limit != 0 && amount > limit
}

// addAttachment stages the temporary file in blobs/, then, while holding the
// store's single writer, publishes it under its digest and records it. Copying
// and hashing happen outside that section; the name and the attachment row are
// created inside it, so the file is in place before any reader can see the row.
func addAttachment(ctx context.Context, db *sql.DB, dir, task, name, source string, limits store.Limits) (store.Attachment, error) {
	// The Rust core falls back to the temporary file's name when the given one
	// is only whitespace; the upload is always written to a file named "upload".
	if strings.TrimSpace(name) == "" {
		name = "upload"
	}
	info, err := os.Stat(source)
	if err != nil {
		return store.Attachment{}, err
	}
	if !info.Mode().IsRegular() {
		return store.Attachment{}, errAttachmentNotFile
	}
	size := uint64(max(0, info.Size()))
	if overAttachmentLimit(limits.MaxFile, size) {
		return store.Attachment{}, attachmentTooLargeError{fmt.Sprintf(
			"the file is %d bytes; this device takes files up to %d bytes", size, limits.MaxFile)}
	}
	// Asked before the file is copied: an unknown task, a subtask and a full
	// task cost nothing.
	if err := checkAttachmentTarget(ctx, db, task); err != nil {
		return store.Attachment{}, err
	}
	used, err := attachmentBytes(ctx, db, task)
	if err != nil {
		return store.Attachment{}, err
	}
	if overAttachmentLimit(limits.MaxTask, used+size) {
		return store.Attachment{}, attachmentTooLargeError{fmt.Sprintf(
			"the task holds %d bytes and the file is %d bytes; this device takes %d bytes per task", used, size, limits.MaxTask)}
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return store.Attachment{}, err
	}
	defer root.Close()
	// The blobs directory is vetted and pinned once, before staging, and this
	// same handle serves every stage, publish and remove below. Re-resolving
	// "blobs" by name for each operation would let a concurrent replacement
	// redirect a later one to a directory this upload never checked.
	blobs, err := attachmentBlobs(root)
	if err != nil {
		return store.Attachment{}, err
	}
	defer blobs.Close()
	digest, written, staged, head, err := stageAttachmentBlob(blobs, source, limits.MaxFile)
	if err != nil {
		return store.Attachment{}, err
	}
	// The staged name is inside the pinned blobs directory and shares its file
	// system with the digest name; it is removed here on every path that does
	// not publish it.
	defer blobs.Remove(staged)

	now := time.Now()
	// The transaction belongs to this upload, not to the request. Beginning it
	// with the request context would arm database/sql's automatic rollback
	// goroutine, which answers a cancellation by rolling back and releasing the
	// SQLite writer lock behind this function's back.
	//
	// Cancellation is still honoured: the admission checks before and inside the
	// transaction use the request context, and an explicit check below guards
	// the commit while the writer lock is ours. Statements that can abort an
	// open transaction run on the owned context, because the driver makes each
	// statement interruptible by its context and an interrupted write makes
	// SQLite roll back and release the lock on its own.
	owned := context.WithoutCancel(ctx)
	tx, err := db.BeginTx(owned, nil)
	if err != nil {
		return store.Attachment{}, err
	}
	committed := false
	defer func() {
		if !committed {
			_ = tx.Rollback()
		}
	}()
	// Asked again with the size the file really had: it may have grown while
	// it was copied, and the task may have taken another file meanwhile.
	if err := checkAttachmentTarget(ctx, tx, task); err != nil {
		return store.Attachment{}, err
	}
	if used, err = attachmentBytes(ctx, tx, task); err != nil {
		return store.Attachment{}, err
	}
	if overAttachmentLimit(limits.MaxTask, used+uint64(written)) {
		return store.Attachment{}, attachmentTooLargeError{fmt.Sprintf(
			"the task holds %d bytes and the file is %d bytes; this device takes %d bytes per task", used, written, limits.MaxTask)}
	}
	// While the writer lock is ours this answer cannot change: no other writer
	// can commit a reference to the digest before this transaction ends. A
	// digest that is already referenced, tombstones included, predates this
	// upload and must survive its failure; its file may even be missing while
	// a row still names it. Publish (restore) it before any mutation and never
	// unlink it, as the Rust core's created/drop_blob_if_unused pair does.
	referenced, err := attachmentDigestUsed(owned, tx, digest)
	if err != nil {
		return store.Attachment{}, err
	}
	if referenced {
		// restore a file that a surviving row names; this upload never
		// unlinks a name that predates it
		if _, _, err := publishAttachmentBlob(ctx, root, blobs, digest, staged, written); err != nil {
			return store.Attachment{}, err
		}
	}
	id, err := newID(now)
	if err != nil {
		return store.Attachment{}, err
	}
	if _, err := tx.ExecContext(owned, `INSERT INTO attachments(id) VALUES(?)`, id); err != nil {
		return store.Attachment{}, err
	}
	fields := []struct {
		key   string
		value any
	}{
		{"task", task},
		{"name", name},
		{"mime", store.AttachmentMIME(name)},
		{"size", written},
		{"sha256", digest},
	}
	for _, field := range fields {
		raw, err := json.Marshal(field.value)
		if err != nil {
			return store.Attachment{}, err
		}
		if _, err := writeFieldTx(owned, tx, "attachment", id, field.key, string(raw), "", now); err != nil {
			return store.Attachment{}, err
		}
	}
	// The rows are ready. A request cancelled after the last statement but
	// before the commit must still fail: check the request context while the
	// writer lock is ours. Both digest paths then end with the same last
	// checks. A fresh digest is published here, after every statement, and
	// the publication re-checks the visible binding after its link. A digest
	// that was already referenced was restored before the rows were written
	// and is never unlinked here, but its binding is checked again after the
	// writes: a name replaced while the rows were written must not leave a
	// committed row for unreachable bytes. Then the request context is
	// checked once more and, if it is still live, COMMIT runs. No SQL
	// statement runs between these checks and COMMIT.
	if err := ctx.Err(); err != nil {
		return store.Attachment{}, err
	}
	var (
		created  bool
		linked   os.FileInfo
		last     func() error
		withdraw func()
	)
	if referenced {
		last = func() error { return checkBlobBinding(root, blobs) }
	} else {
		// The digest was not referenced when this transaction began, so the
		// bytes are new to the store. publishAttachmentBlob links the
		// complete file and re-checks the visible binding after the link.
		last = func() error {
			var err error
			created, linked, err = publishAttachmentBlob(ctx, root, blobs, digest, staged, written)
			return err
		}
		// Withdrawal is safe only at this boundary: the transaction is still
		// open, so the upload still owns the SQLite writer lock and no other
		// writer can have committed a reference to the name, and the commit
		// is definitely not attempted. withdrawFreshBlob re-checks the inode
		// so a replaced digest is left alone.
		withdraw = func() { withdrawFreshBlob(blobs, digest, created, linked) }
	}
	if err := finishAttachmentCommit(ctx, tx, last, withdraw); err != nil {
		return store.Attachment{}, err
	}
	committed = true

	// The reply is frozen from the record this transaction wrote and the
	// bounded header read while copying. Reading the task back would let a
	// purge that lands after COMMIT answer a committed upload with a false
	// "not found"; the row and the blob above are the proof that it succeeded.
	return store.CommittedAttachment(id, name, uint64(written), digest, head), nil
}

// committer is the part of *sql.Tx the final boundary needs.
type committer interface{ Commit() error }

// finishAttachmentCommit runs an upload's last filesystem step and final
// checks, then commits. The step is either the publication of a fresh digest,
// which re-checks the visible binding after its link, or, for a digest that was
// already referenced, a binding check after the rows were written. A
// publication may verify an existing digest byte by byte; a cancellation that
// arrives during that verification must stop the upload before COMMIT, so the
// context is consulted after the step and nothing but COMMIT follows it. The
// transaction is still owned by the upload, so an abort here returns to
// addAttachment and its deferred rollback, not to database/sql's cancellation
// goroutine.
//
// withdraw, when non-nil, runs only if the request is cancelled after the step
// and before COMMIT. At that point the transaction is still open (the writer
// lock is ours) and the commit is definitely not attempted, so a fresh name the
// step created is unreferenced and may be removed; withdraw re-checks its
// identity first. A failed COMMIT keeps its published bytes: the outcome is
// unknown (an I/O error can leave the transaction neither clearly committed nor
// clearly rolled back), and deleting a blob the store may have kept would break
// a committed row. A cancellation on the already-referenced path has no
// withdraw and leaves the complete blob in place, because the rows that named
// it before this upload still need it.
func finishAttachmentCommit(ctx context.Context, tx committer, last func() error, withdraw func()) error {
	if last != nil {
		if err := last(); err != nil {
			return err
		}
	}
	if err := ctx.Err(); err != nil {
		if withdraw != nil {
			withdraw()
		}
		return err
	}
	return tx.Commit()
}

// checkAttachmentTarget mirrors the Rust checks: the task must exist and must
// not be a subtask.
func checkAttachmentTarget(ctx context.Context, q queryRower, task string) error {
	var exists, subtask bool
	if err := q.QueryRowContext(ctx, `SELECT
		EXISTS(SELECT 1 FROM tasks WHERE id=? AND purged=0),
		EXISTS(SELECT 1 FROM tasks t JOIN tasks p ON p.id=t.eff_parent WHERE t.id=? AND p.project=0)`,
		task, task).Scan(&exists, &subtask); err != nil {
		return err
	}
	if !exists {
		return sql.ErrNoRows
	}
	if subtask {
		return errAttachmentSubtask
	}
	return nil
}

type queryRower interface {
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
}

// attachmentBytes is what the live attachments of one task weigh, as the task quota counts it.
func attachmentBytes(ctx context.Context, q queryRower, task string) (uint64, error) {
	var sum int64
	if err := q.QueryRowContext(ctx, `SELECT coalesce(sum(size),0) FROM attachments WHERE task_id=? AND deleted=0`, task).Scan(&sum); err != nil {
		return 0, err
	}
	return uint64(max(0, sum)), nil
}

// attachmentDigestUsed reports whether any attachment row, tombstone included,
// still refers to digest. It mirrors the Rust drop_blob_if_unused query.
func attachmentDigestUsed(ctx context.Context, q queryRower, digest string) (bool, error) {
	var used bool
	if err := q.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM attachments WHERE sha256 = ?)`, digest).Scan(&used); err != nil {
		return false, err
	}
	return used, nil
}

// attachmentBlobDir is the single name under the data directory that holds
// published blob content.
const attachmentBlobDir = "blobs"

// attachmentBlobs makes sure the data directory has a plain blobs directory
// and returns that directory pinned open. A blobs path that is a link, even
// one that stays inside the data root, is refused rather than followed: every
// write goes through the returned handle, so only a real directory below the
// root is used.
//
// Pinning matters for more than the terminal check. If the name were resolved
// again for every stage/publish/remove, a concurrent replacement of "blobs"
// with another directory (or an in-root link) between the check and one of
// those operations could redirect that operation. The handle returned here is
// the directory this call vetted, and every later operation uses it. The
// caller also re-checks at publish time that the visible name still resolves
// to this handle and fails closed if it does not.
//
// A FIFO or device must not be opened here: opening one would wait for a peer
// or touch hardware. An existing non-directory is already refused before the
// open: MkdirAll fails on it and the Lstat below rejects anything that is not a
// plain directory. os.Root.OpenRoot opens the name with O_RDONLY but without
// O_NONBLOCK or O_DIRECTORY, and the standard library offers no way to build a
// Root from an already-opened directory descriptor, so a non-blocking,
// directory-only open of this subroot cannot be expressed without
// reimplementing Root. The residual is the instant between the Lstat and
// OpenRoot: a concurrent swap to a FIFO there could block, which the
// administrative scope below excludes.
//
// Residual scope: the data directory itself is opened once by os.OpenRoot in
// addAttachment, so replacing the data-directory path after that open cannot
// redirect this upload; replacing it before the open is administrative and
// outside the upload. Likewise, an administrator who changes or replaces an
// entry in the private blobs directory after the last check is outside the
// storage contract; no upload can serialize against arbitrary live mutation of
// a directory only trusted administration may write. The checks here and in
// confirmBlobBinding make every boundary the upload itself controls fail
// closed.
func attachmentBlobs(root *os.Root) (*os.Root, error) {
	if err := root.MkdirAll(attachmentBlobDir, 0o700); err != nil {
		return nil, err
	}
	info, err := root.Lstat(attachmentBlobDir)
	if err != nil {
		return nil, err
	}
	if info.Mode()&fs.ModeSymlink != 0 || !info.IsDir() {
		return nil, fs.ErrInvalid
	}
	// OpenRoot opens the terminal name without following a link, so a link
	// that appeared after the lstat fails here. The handle is then compared
	// with the directory the lstat vetted: a different plain directory swapped
	// in between the two calls is refused rather than adopted.
	pinned, err := root.OpenRoot(attachmentBlobDir)
	if err != nil {
		return nil, err
	}
	opened, err := pinned.Stat(".")
	if err != nil {
		_ = pinned.Close()
		return nil, err
	}
	current, err := root.Lstat(attachmentBlobDir)
	if err != nil {
		_ = pinned.Close()
		return nil, err
	}
	if !opened.IsDir() || !os.SameFile(info, opened) || !os.SameFile(opened, current) {
		_ = pinned.Close()
		return nil, fs.ErrInvalid
	}
	return pinned, nil
}

// stageAttachmentBlob writes source into the pinned blobs directory as
// .upload-<id>.part in pieces and returns the digest, the size, the staged
// name and its first bytes. It does not publish. Every path is relative to the
// pinned directory, so no name lookup below "blobs" can leave it or follow a
// replacement of "blobs" itself.
func stageAttachmentBlob(blobs *os.Root, source string, limit uint64) (string, int64, string, []byte, error) {
	name, err := newID(time.Now())
	if err != nil {
		return "", 0, "", nil, err
	}
	staged := ".upload-" + name + ".part"
	tmp, err := blobs.OpenFile(staged, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return "", 0, "", nil, err
	}
	input, err := os.Open(source)
	if err != nil {
		_ = tmp.Close()
		_ = blobs.Remove(staged)
		return "", 0, "", nil, err
	}
	defer input.Close()
	fail := func(err error) (string, int64, string, []byte, error) {
		_ = tmp.Close()
		_ = blobs.Remove(staged)
		return "", 0, "", nil, err
	}
	hasher := sha256.New()
	buffer := make([]byte, 64*1024)
	head := make([]byte, 0, attachmentHeaderLen)
	var size int64
	for {
		read, err := input.Read(buffer)
		if read > 0 {
			size += int64(read)
			if overAttachmentLimit(limit, uint64(size)) {
				return fail(attachmentTooLargeError{fmt.Sprintf(
					"the file became larger than %d bytes while it was copied", limit)})
			}
			if left := attachmentHeaderLen - len(head); left > 0 {
				head = append(head, buffer[:min(read, left)]...)
			}
			if _, err := tmp.Write(buffer[:read]); err != nil {
				return fail(err)
			}
			hasher.Write(buffer[:read])
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			return fail(err)
		}
	}
	if err := tmp.Close(); err != nil {
		_ = blobs.Remove(staged)
		return "", 0, "", nil, err
	}
	return hex.EncodeToString(hasher.Sum(nil)), size, staged, head, nil
}

// publishAttachmentBlob puts the staged bytes under blobs/<digest> without
// replacing an existing file. It reports whether this call created the name and,
// when it did, the identity of the inode it linked (taken from the staged file,
// which shares that inode), so a later cancellation can withdraw the name only
// while it still holds this upload's file.
//
// A hard link is atomic and fails when the name is taken, so two writers cannot
// both believe they created the same blob. The staged file lives in the pinned
// blobs directory, so it and the digest name share a file system. If the file
// system cannot create the link, this fails closed: copying into the digest
// name would publish a partial file under its final name before the bytes are
// complete. Packaging must therefore provide a data directory on a file system
// that supports hard links (all normal local file systems do); otherwise
// uploads answer 500 and publish nothing.
//
// When the digest name already exists, its bytes are verified against the
// staged content and its expected size before it is reused. A regular file is
// not proof of the right content: same-length corruption would otherwise be
// silently shared by a new attachment row, so a mismatch refuses the upload
// and leaves the existing file untouched. A link or special file under the
// digest name is refused by verifyExistingBlob, never followed or opened in a
// way that can block.
//
// The visible blobs binding is checked before any mutation and again after the
// link (or the verification), before the caller may commit. A name swapped
// while the upload ran could otherwise leave the digest linked in a directory
// readers no longer use, so a committed row would name unreachable bytes. See
// confirmBlobBinding for the boundary and its scope.
func publishAttachmentBlob(ctx context.Context, root, blobs *os.Root, digest, staged string, size int64) (bool, os.FileInfo, error) {
	if len(digest) != 64 || strings.Trim(digest, "0123456789abcdef") != "" {
		return false, nil, errors.New("invalid attachment digest")
	}
	if err := checkBlobBinding(root, blobs); err != nil {
		return false, nil, err
	}
	// The staged name was created by this upload with O_EXCL. A successful
	// link makes the digest a second name for its inode, so this identity is
	// what a later withdrawal compares against a replaced digest.
	stagedInfo, err := blobs.Lstat(staged)
	if err != nil {
		return false, nil, err
	}
	created := false
	switch err := blobs.Link(staged, digest); {
	case err == nil:
		created = true
	case errors.Is(err, fs.ErrExist):
		if err := verifyExistingBlob(ctx, blobs, digest, size); err != nil {
			return false, nil, err
		}
	default:
		return false, nil, err
	}
	// The link (or the verification of a pre-existing name) was the last
	// mutation. Check the binding now, as late as the mutation order allows;
	// confirmBlobBinding withdraws a name this call created if the visible
	// directory no longer matches the pinned one.
	if err := confirmBlobBinding(root, blobs, digest, created); err != nil {
		return false, nil, err
	}
	if !created {
		// A pre-existing digest needs no withdrawal, so the staged copy is
		// consumed here as before.
		_ = blobs.Remove(staged)
	}
	// When this call created the digest, the staged name stays until the
	// caller's cleanup. It is a second link to the same inode, so a digest an
	// administrator replaces before the caller withdraws it cannot reuse the
	// inode number: the identity check in withdrawFreshBlob stays exact.
	return created, stagedInfo, nil
}

// withdrawFreshBlob removes a digest name that this upload created when the
// request is cancelled after the link but before COMMIT. It runs while the
// upload's transaction is still open, so the upload still owns the SQLite
// writer lock: no other writer can have committed a reference to the name, and
// the commit is definitely not attempted. The name is removed only when the
// pinned directory still holds exactly the inode that was linked; a digest an
// administrator replaced meanwhile, or one whose identity is unknown, is left
// alone.
func withdrawFreshBlob(blobs *os.Root, digest string, created bool, linked os.FileInfo) {
	if !created || linked == nil {
		return
	}
	current, err := blobs.Lstat(digest)
	if err != nil || !current.Mode().IsRegular() || !os.SameFile(linked, current) {
		return
	}
	_ = blobs.Remove(digest)
}

// confirmBlobBinding is the publish boundary that runs after the last
// filesystem mutation: the visible blobs name must still resolve to the pinned
// directory. When it does not, a digest created by this publish is unlinked
// again from the pinned directory, because no reader can reach it through the
// replaced name and committing a row for it would be a lie. A digest that was
// already present is left alone; it predates this upload.
//
// Scope: the check cannot serialize against an administrator who keeps
// mutating the private data directory after it. A replacement that lands after
// this last check and before COMMIT is outside the storage contract: the
// directory is private, and only trusted administration can write it. This
// function guarantees the deterministic boundary it runs at, not immunity to
// arbitrary live filesystem mutation.
func confirmBlobBinding(root, blobs *os.Root, digest string, created bool) error {
	if err := checkBlobBinding(root, blobs); err != nil {
		if created {
			_ = blobs.Remove(digest)
		}
		return err
	}
	return nil
}

// checkBlobBinding reports whether the visible blobs name still resolves to
// the pinned directory. A replaced name, a link, or a different directory is a
// changed binding; the caller fails closed instead of publishing.
func checkBlobBinding(root, blobs *os.Root) error {
	pinned, err := blobs.Stat(".")
	if err != nil {
		return err
	}
	current, err := root.Lstat(attachmentBlobDir)
	if err != nil {
		return err
	}
	if current.Mode()&fs.ModeSymlink != 0 || !current.IsDir() || !os.SameFile(pinned, current) {
		return fs.ErrInvalid
	}
	return nil
}

// verifyExistingBlob checks that the digest name holds exactly the content
// this upload staged: a regular file of the expected size with the expected
// SHA-256. The digest is computed from the staged bytes by stageAttachmentBlob,
// so the expected digest and size are the upload's own knowledge, not a value
// read back from the store.
//
// The name is opened through openPinnedRegular, which refuses links, FIFOs and
// other special files from the checked directory entry and opens without
// blocking; a FIFO under the digest name therefore fails the upload instead of
// waiting forever for a writer. The opened descriptor is compared with the
// entry, and the file is streamed through a fixed 64 KiB buffer, so a large or
// corrupt file cannot exhaust memory and a file that grows or shrinks during
// the check is refused. The request context is consulted between chunks: the
// check is bounded by the caller's cancellation, not only by the file size,
// and never passes the context into a filesystem syscall.
func verifyExistingBlob(ctx context.Context, blobs *os.Root, digest string, size int64) error {
	file, err := openPinnedRegular(blobs, digest)
	if err != nil {
		return err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return err
	}
	if info.Size() != size {
		return fmt.Errorf("existing attachment blob is %d bytes, expected %d", info.Size(), size)
	}
	hasher := sha256.New()
	buffer := make([]byte, 64*1024)
	var read int64
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		n, err := file.Read(buffer)
		if n > 0 {
			read += int64(n)
			if read > size {
				return errors.New("existing attachment blob grew while it was verified")
			}
			hasher.Write(buffer[:n])
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			return err
		}
	}
	if read != size {
		return errors.New("existing attachment blob changed while it was verified")
	}
	if got := hex.EncodeToString(hasher.Sum(nil)); got != digest {
		return fmt.Errorf("existing attachment blob %s does not match its digest", digest)
	}
	return nil
}
