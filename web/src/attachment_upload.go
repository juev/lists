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
	"sync"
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
	// errUploadSessionGone ends an upload whose session was logged out or
	// expired before the upload reached the boundary where its history entry
	// would be created. The upload commits nothing.
	errUploadSessionGone = errors.New("upload session ended")
	// errUploadTokenReadOnly ends an upload whose token was narrowed to read
	// while the body was arriving. It is a scope refusal (403), not a lost
	// credential (401): the token still exists and is valid for reads.
	errUploadTokenReadOnly = errors.New("upload token may only read")
	// errBlobNeedsReverify asks the upload to release the session lock and
	// verify the digest name again. It means the name is no longer the file
	// that was verified before the lock, or that it was absent then and
	// appeared since; re-reading it is unbounded work and must not run under
	// the lock, so the locked attempt is retried after a fresh verification.
	errBlobNeedsReverify = errors.New("attachment blob changed at publication")
	// errBlobVerifyUnstable refuses an upload whose digest name kept changing
	// through every bounded verification attempt.
	errBlobVerifyUnstable = errors.New("attachment blob changed repeatedly")
)

// blobCommitAttempts bounds how many times an upload re-verifies a changing
// digest name and retries its locked commit. Each retry follows a fresh
// verification outside the lock; the bound keeps a hostile or pathological
// churn from looping, while a normal race between identical writers costs one.
const blobCommitAttempts = 3

// blobVerifyAttempts bounds how many times one verification looks at a digest
// name whose regular entry changed identity between its directory look and its
// open. Another upload's withdrawal and republication is ordinary churn and
// costs one more look; a name that keeps changing fails closed.
const blobVerifyAttempts = 3

// attachmentHeaderLen is how many leading bytes the R85 sniffing reads, as the
// Rust core does when it helps a nameless type.
const attachmentHeaderLen = 16

// uploadHistory is the session-history side of an upload. /api/call holds the
// same mu while it changes a session's history, so the attachment transaction
// and its undo entry run under it: an undo cannot slip between the commit and
// the entry, and the lock order is always history then database, as /api/call
// uses. Body, staging and verification of an existing blob stay outside the
// lock; so does the reply, which is written after addAttachment returns.
type uploadHistory struct {
	mu *sync.Mutex
	// revalidate is called with mu held before any publication and again after
	// the last filesystem step, immediately before COMMIT. It returns
	// errUploadSessionGone when the session that sent the upload no longer
	// exists, so the upload rolls back instead of publishing for, or leaving an
	// attachment no live session can undo. A token that still exists but was
	// narrowed to read returns errUploadTokenReadOnly, which is answered with
	// 403 rather than 401.
	revalidate func() error
	record     func([]taskEdit)
}

// serveUpload is the Rust-compatible POST /api/upload: the request body is the
// raw file, task and name come from the query, and the reply is the attachment.
// The limits are the pair the process pinned when it started, as Rust's Store
// keeps them in memory.
func serveUpload(w http.ResponseWriter, r *http.Request, db *sql.DB, dir string, limits store.Limits, history uploadHistory) {
	q := r.URL.Query()
	task := q.Get("task")
	name := strings.NewReplacer("/", "_", "\\", "_").Replace(q.Get("name"))
	if name == "" {
		name = "file"
	}
	// The server's read and write deadlines bound the whole exchange for
	// ordinary requests, but an upload is a stream: a body that keeps arriving
	// may outlive either window. The read deadline is re-armed before each
	// piece in saveUploadBody and the write deadline before the body, before
	// publication and before the reply. A writer that cannot set deadlines
	// reports http.ErrNotSupported; it keeps whatever bound its server or test
	// already gave the connection, and the request proceeds. Any other setter
	// failure is a setup failure: the upload stops before the next read or
	// before publication rather than running without the bound.
	controller := http.NewResponseController(w)
	if err := setUploadWriteDeadline(controller); err != nil {
		apiError(w, http.StatusInternalServerError, "could not store attachment")
		return
	}
	tmpDir, err := os.MkdirTemp("", "lists-upload-")
	if err != nil {
		apiError(w, http.StatusInternalServerError, "could not store attachment")
		return
	}
	defer os.RemoveAll(tmpDir)
	tmp := filepath.Join(tmpDir, "upload")
	// R140: the body goes to the disk as it arrives; only the limit can stop it.
	err = saveUploadBody(controller, r, tmp, limits.MaxFile)
	// The reply starts now, whatever the body took; the server's write window
	// is measured from this point rather than from the start of the request.
	// A write deadline that cannot be re-armed here is a setup failure: the
	// upload returns before publication, so no blob, row or undo entry exists.
	if writeErr := setUploadWriteDeadline(controller); writeErr != nil {
		apiError(w, http.StatusInternalServerError, "could not store attachment")
		return
	}
	if err != nil {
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
	added, err := addAttachment(r.Context(), db, dir, task, name, tmp, limits, history)
	if err != nil {
		var tooLarge attachmentTooLargeError
		switch {
		case errors.Is(err, errUploadSessionGone):
			apiError(w, http.StatusUnauthorized, "login required")
		case errors.Is(err, errUploadTokenReadOnly):
			apiError(w, http.StatusForbidden, "this token may only read")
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
	// Publication can take its own time; the reply still gets a full window.
	// The upload is already committed here, so a failure to re-arm the write
	// deadline cannot undo it or turn it into a failure: the reply uses the
	// bound the connection already has and the committed rows stay as they are.
	_ = setUploadWriteDeadline(controller)
	apiJSON(w, http.StatusOK, added)
}

// setUploadReadDeadline re-arms the connection's read deadline before a body
// read. http.ErrNotSupported means the writer cannot control deadlines at all;
// that is not an upload failure, because the bound its server or test already
// put on the connection is still in force and re-arming only ever extends it.
// Any other error means the bound cannot be renewed, so the caller stops
// before the next read instead of reading without one.
func setUploadReadDeadline(controller *http.ResponseController) error {
	if err := controller.SetReadDeadline(time.Now().Add(serverReadTimeout)); err != nil && !errors.Is(err, http.ErrNotSupported) {
		return err
	}
	return nil
}

// setUploadWriteDeadline re-arms the connection's write deadline. It follows
// the same ErrNotSupported rule as setUploadReadDeadline.
func setUploadWriteDeadline(controller *http.ResponseController) error {
	if err := controller.SetWriteDeadline(time.Now().Add(serverWriteTimeout)); err != nil && !errors.Is(err, http.ErrNotSupported) {
		return err
	}
	return nil
}

// saveUploadBody writes the request body to path in pieces, so the file is
// never held in memory whole. Zero as the limit means no limit. Each read is
// given a fresh serverReadTimeout window on the connection: a body that keeps
// arriving is not cut by the server's single-request ReadTimeout, while a
// sender that stops making progress fails that read and is released. A
// deadline that cannot be set stops the copy before the next read. The
// canonical http.NoBody is already at EOF and takes no read deadline; every
// other body, zero-length streams included, still gets one per read.
func saveUploadBody(controller *http.ResponseController, r *http.Request, path string, limit uint64) error {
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
		// http.NoBody is already at EOF: there is no read to bound, and a
		// deadline set after the body ended can fail on a real connection.
		// Only the canonical sentinel is exempt; ContentLength is not used
		// to classify other bodies.
		if r.Body != http.NoBody {
			if err := setUploadReadDeadline(controller); err != nil {
				return err
			}
		}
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

// addAttachment stages the temporary file in blobs/, verifies a digest that is
// already stored, then, under the session lock and holding the store's single
// writer, creates the attachment row, publishes the blob under its digest and
// records the undo entry. Copying, hashing and the verification of an existing
// digest happen outside both locks; the name and the attachment row are created
// inside them, so the file is in place before any reader can see the row. If the
// digest name stops matching the descriptor that was verified, the locked part
// is retried after a fresh verification outside both locks.
func addAttachment(ctx context.Context, db *sql.DB, dir, task, name, source string, limits store.Limits, history uploadHistory) (store.Attachment, error) {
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

	// The bytes are known now, so a digest name that is already there can be
	// verified here, before the session lock: reading the whole existing file
	// is unbounded work and must not stall other sessions' writes or their
	// logins and logouts. The check keeps the descriptor it verified open; the
	// publish below compares the name it finds against that pinned identity
	// instead of hashing the file again.
	evidence, err := checkAttachmentBlob(ctx, blobs, digest, written)
	if err != nil {
		return store.Attachment{}, err
	}
	defer func() { evidence.close() }()

	attempt := attachmentCommitAttempt{
		ctx:     ctx,
		owned:   context.WithoutCancel(ctx),
		db:      db,
		root:    root,
		blobs:   blobs,
		task:    task,
		name:    name,
		digest:  digest,
		staged:  staged,
		written: written,
		head:    head,
		now:     time.Now(),
		limits:  limits,
		history: history,
	}
	// A digest name that changes between the pre-lock verification and the
	// publish cannot be re-verified under the lock. The attempt then releases
	// the transaction and the lock, the name is verified again outside both,
	// and the locked attempt is retried a bounded number of times. A normal
	// race between identical writers therefore costs one re-verification; a
	// name that keeps changing fails closed.
	for tries := 0; ; tries++ {
		added, err := attempt.commit(evidence)
		if !errors.Is(err, errBlobNeedsReverify) {
			return added, err
		}
		if tries+1 >= blobCommitAttempts {
			return store.Attachment{}, errBlobVerifyUnstable
		}
		evidence.close()
		if evidence, err = checkAttachmentBlob(ctx, blobs, digest, written); err != nil {
			return store.Attachment{}, err
		}
	}
}

// attachmentCommitAttempt is the locked half of an upload: the immediate
// transaction, its final publication and the history entry. The upload can
// repeat it after a fresh verification of a digest name that changed, with the
// session lock and the transaction fully released between attempts.
type attachmentCommitAttempt struct {
	ctx     context.Context
	owned   context.Context
	db      *sql.DB
	root    *os.Root
	blobs   *os.Root
	task    string
	name    string
	digest  string
	staged  string
	written int64
	head    []byte
	now     time.Time
	limits  store.Limits
	history uploadHistory
}

// sessionLive revalidates the session that will be booked under the upload. It
// runs with the history lock held, so a logout cannot slip between the check
// and the entry appended after COMMIT.
func (a attachmentCommitAttempt) sessionLive() error {
	if a.history.revalidate == nil {
		return nil
	}
	return a.history.revalidate()
}

// commit runs one locked attempt. It returns errBlobNeedsReverify only when the
// digest name cannot be proven to be the descriptor verified before the lock;
// by then the transaction has rolled back and the lock is released, so the
// caller may verify the name again and retry.
func (a attachmentCommitAttempt) commit(evidence blobEvidence) (store.Attachment, error) {
	// The transaction belongs to this upload, not to the request. Beginning it
	// with the request context would arm database/sql's automatic rollback
	// goroutine, which answers a cancellation by rolling back and releasing
	// the SQLite writer lock behind this function's back.
	//
	// Cancellation is still honoured: the admission checks before and inside
	// the transaction use the request context, and an explicit check below
	// guards the commit while the writer lock is ours. Statements that can
	// abort an open transaction run on the owned context, because the driver
	// makes each statement interruptible by its context and an interrupted
	// write makes SQLite roll back and release the lock on its own.
	//
	// The history lock is taken before the immediate transaction, never while
	// holding it: /api/call takes the same lock first and the SQLite writer
	// second, so the reverse order here would deadlock against an undo. The
	// lock covers the transaction, its final publication and the entry this
	// upload appends. The body, the staged copy and the verification of an
	// existing digest all stay outside it.
	a.history.mu.Lock()
	defer a.history.mu.Unlock()
	tx, err := a.db.BeginTx(a.owned, nil)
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
	if err := checkAttachmentTarget(a.ctx, tx, a.task); err != nil {
		return store.Attachment{}, err
	}
	used, err := attachmentBytes(a.ctx, tx, a.task)
	if err != nil {
		return store.Attachment{}, err
	}
	if overAttachmentLimit(a.limits.MaxTask, used+uint64(a.written)) {
		return store.Attachment{}, attachmentTooLargeError{fmt.Sprintf(
			"the task holds %d bytes and the file is %d bytes; this device takes %d bytes per task", used, a.written, a.limits.MaxTask)}
	}
	// While the writer lock is ours this answer cannot change: no other writer
	// can commit a reference to the digest before this transaction ends. A
	// digest that is already referenced, tombstones included, predates this
	// upload and must survive its failure; its file may even be missing while
	// a row still names it. Publish (restore) it before any mutation and never
	// unlink it, as the Rust core's created/drop_blob_if_unused pair does.
	referenced, err := attachmentDigestUsed(a.owned, tx, a.digest)
	if err != nil {
		return store.Attachment{}, err
	}
	// The session this upload will be booked under is revalidated twice: here,
	// before anything is published, and again after the last filesystem step,
	// immediately before COMMIT (see finishAttachmentCommit). This first gate
	// keeps a session that ended while the body was still arriving from
	// restoring bytes an existing row names or writing rows at all; the second
	// covers a login whose lifetime runs out while the publication or the
	// binding check is in flight. mu is held, so a logout cannot run between
	// either check and the entry appended after the commit.
	if err := a.sessionLive(); err != nil {
		return store.Attachment{}, err
	}
	if referenced {
		// restore a file that a surviving row names; this upload never
		// unlinks a name that predates it
		if _, _, err := publishAttachmentBlobChecked(a.ctx, a.root, a.blobs, a.digest, a.staged, a.written, evidence); err != nil {
			return store.Attachment{}, err
		}
	}
	id, err := newID(a.now)
	if err != nil {
		return store.Attachment{}, err
	}
	if _, err := tx.ExecContext(a.owned, `INSERT INTO attachments(id) VALUES(?)`, id); err != nil {
		return store.Attachment{}, err
	}
	fields := []struct {
		key   string
		value any
	}{
		{"task", a.task},
		{"name", a.name},
		{"mime", store.AttachmentMIME(a.name)},
		{"size", a.written},
		{"sha256", a.digest},
	}
	// The attachment is new, so undoing this upload takes back the object the
	// way the Rust Step does for a record that did not exist: the registers are
	// not restored and one of them tombstones the row. The blob stays, exactly
	// as the Rust core's undo and remove_attachment leave it; a digest shared
	// with another attachment therefore keeps its bytes for that row.
	edits := make([]taskEdit, 0, len(fields))
	for _, field := range fields {
		raw, err := json.Marshal(field.value)
		if err != nil {
			return store.Attachment{}, err
		}
		edit, err := writeFieldTx(a.owned, tx, "attachment", id, field.key, string(raw), "", a.now)
		if err != nil {
			return store.Attachment{}, err
		}
		edit.keepOnUndo = true
		edit.deleteOnUndo = field.key == "task"
		edits = append(edits, edit)
	}
	// The rows are ready. A request cancelled after the last statement but
	// before the commit must still fail: check the request context while the
	// writer lock is ours. Both digest paths then end with the same last
	// checks. A fresh digest is published here, after every statement, and
	// the publication re-checks the visible binding after its link. A digest
	// that was already referenced was restored before the rows were written
	// and is never unlinked here, but its binding is checked again after the
	// writes: a name replaced while the rows were written must not leave a
	// committed row for unreachable bytes. Then the request context and the
	// session are checked once more, after that step, and COMMIT runs last.
	// No SQL statement and no filesystem mutation runs between those checks
	// and COMMIT.
	if err := a.ctx.Err(); err != nil {
		return store.Attachment{}, err
	}
	var (
		created  bool
		linked   os.FileInfo
		last     func() error
		withdraw func()
	)
	if referenced {
		last = func() error { return checkBlobBinding(a.root, a.blobs) }
	} else {
		// The digest was not referenced when this transaction began, so the
		// bytes are new to the store. publishAttachmentBlob links the
		// complete file and re-checks the visible binding after the link.
		last = func() error {
			var err error
			created, linked, err = publishAttachmentBlobChecked(a.ctx, a.root, a.blobs, a.digest, a.staged, a.written, evidence)
			return err
		}
		// Withdrawal is safe only at this boundary: the transaction is still
		// open, so the upload still owns the SQLite writer lock and no other
		// writer can have committed a reference to the name, and the commit
		// is definitely not attempted. withdrawFreshBlob re-checks the inode
		// so a replaced digest is left alone.
		withdraw = func() { withdrawFreshBlob(a.blobs, a.digest, created, linked) }
	}
	// The last step and both final checks run inside finishAttachmentCommit:
	// the publication or binding check, the request context, and the session.
	// The session is revalidated after that step, immediately before COMMIT,
	// so a login that expires while the publication is in flight still commits
	// nothing and answers 401; mu is held throughout, so a logout cannot run
	// between the check and the entry appended after the commit.
	if err := finishAttachmentCommit(a.ctx, tx, last, a.sessionLive, withdraw); err != nil {
		return store.Attachment{}, err
	}
	committed = true
	// The commit succeeded, so the upload is one undoable action. A failed
	// upload reaches neither this line nor the record, so it consumes no entry.
	a.history.record(edits)
	// The reply is frozen from the record this transaction wrote and the
	// bounded header read while copying. Reading the task back would let a
	// purge that lands after COMMIT answer a committed upload with a false
	// "not found"; the row and the blob above are the proof that it succeeded.
	return store.CommittedAttachment(id, a.name, uint64(a.written), a.digest, a.head), nil
}

// committer is the part of *sql.Tx the final boundary needs.
type committer interface{ Commit() error }

// finishAttachmentCommit runs an upload's last filesystem step and final
// checks, then commits. The step is either the publication of a fresh digest,
// which re-checks the visible binding after its link, or, for a digest that was
// already referenced, a binding check after the rows were written. A
// publication may verify an existing digest byte by byte; a cancellation that
// arrives during that verification must stop the upload before COMMIT, so the
// context is consulted after the step and nothing but the session gate and
// COMMIT follows it. The transaction is still owned by the upload, so an abort
// here returns to addAttachment and its deferred rollback, not to database/sql's
// cancellation goroutine.
//
// sessionLive revalidates the login that will be booked under the upload. The
// step above is the last filesystem action that can block, so this is the last
// boundary before COMMIT at which a session that retired while the step ran can
// still stop the upload; a session that expires after it is indistinguishable
// from one that expires between the check and COMMIT, which no lock can close.
//
// withdraw, when non-nil, runs only if the request is cancelled or the session
// retired after the step and before COMMIT. At that point the transaction is
// still open (the writer lock is ours) and the commit is definitely not
// attempted, so a fresh name the step created is unreferenced and may be
// removed; withdraw re-checks its identity first. A failed COMMIT keeps its
// published bytes: the outcome is unknown (an I/O error can leave the
// transaction neither clearly committed nor clearly rolled back), and deleting
// a blob the store may have kept would break a committed row. A cancellation
// or a retired session on the already-referenced path has no withdraw and
// leaves the complete blob in place, because the rows that named it before
// this upload still need it.
func finishAttachmentCommit(ctx context.Context, tx committer, last func() error, sessionLive func() error, withdraw func()) error {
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
	// The last filesystem step is behind us. A login whose lifetime ran out
	// while the publication or the binding check was in flight is invisible to
	// the gate before that step, so the session is revalidated here, as late
	// as the commit order allows. mu is held, so a logout cannot run between
	// this check and the entry appended after COMMIT; the transaction is
	// still open, so a fresh name this upload created is known to be its own
	// and unreferenced and may be withdrawn before the commit is attempted.
	if sessionLive != nil {
		if err := sessionLive(); err != nil {
			if withdraw != nil {
				withdraw()
			}
			return err
		}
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

// blobEvidence is what the upload learned about the digest name before it took
// the session lock: whether it looked at all and, when a name was there, the
// open descriptor whose bytes it verified. The descriptor is pinned until the
// publish has compared the name against it, so the inode cannot be reused and
// the comparison is an identity proof rather than a size guess. A name that
// was absent when the upload looked leaves file nil; if it appears later it is
// verified again, never accepted on type and size alone.
type blobEvidence struct {
	checked bool
	file    *os.File
}

// close releases the pinned descriptor. It is safe to call more than once.
func (e *blobEvidence) close() {
	if e.file != nil {
		_ = e.file.Close()
		e.file = nil
	}
}

// checkAttachmentBlob verifies a digest name that is already present, before
// the session lock is taken. It reports whether the name was there and, when it
// was, keeps the verified descriptor open on the evidence. A name that is a
// link, a FIFO or another special file, or whose bytes differ, refuses the
// upload here, exactly as the publish used to do under the lock. A name that
// disappears between the directory look and the open is treated as absent: a
// concurrent upload's rollback is not a storage failure, and this upload's own
// link decides. A regular name that another writer withdraws and republishes in
// that same window is verified again, still before the lock, by
// openVerifiedBlob; only a name that keeps changing fails.
func checkAttachmentBlob(ctx context.Context, blobs *os.Root, digest string, size int64) (blobEvidence, error) {
	file, _, err := openVerifiedBlob(ctx, blobs, digest, size)
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return blobEvidence{checked: true}, nil
	case err != nil:
		return blobEvidence{}, err
	}
	return blobEvidence{checked: true, file: file}, nil
}

// publishAttachmentBlob publishes the staged bytes under blobs/<digest> without
// replacing an existing file, verifying the bytes of a name that is already
// there. It is the strict form, used where no verification happened before the
// call; the upload path verifies before its lock and uses
// publishAttachmentBlobChecked instead.
func publishAttachmentBlob(ctx context.Context, root, blobs *os.Root, digest, staged string, size int64) (bool, os.FileInfo, error) {
	return publishAttachmentBlobChecked(ctx, root, blobs, digest, staged, size, blobEvidence{})
}

// publishAttachmentBlobChecked puts the staged bytes under blobs/<digest>
// without replacing an existing file. It reports whether this call created the
// name and, when it did, the identity of the inode it linked (taken from the
// staged file, which shares that inode), so a later cancellation can withdraw
// the name only while it still holds this upload's file.
// A hard link is atomic and fails when the name is taken, so two writers cannot
// both believe they created the same blob. The staged file lives in the pinned
// blobs directory, so it and the digest name share a file system. If the file
// system cannot create the link, this fails closed: copying into the digest
// name would publish a partial file under its final name before the bytes are
// complete. Packaging must therefore provide a data directory on a file system
// that supports hard links (all normal local file systems do); otherwise
// uploads answer 500 and publish nothing.
//
// When the digest name already exists, evidence decides how it is accepted.
// Without evidence the bytes are verified here, by reading the file (the strict
// form). With evidence only the identity and the size are compared: the name
// must still hold the very descriptor that was verified outside the lock, and
// holding that descriptor open makes the comparison proof against removal and
// inode reuse. A name that was absent when the upload looked, or one that is no
// longer that descriptor, is never reused on type and size alone; the call
// returns errBlobNeedsReverify so the caller can read the name outside the lock
// and retry. A link or special file under the digest name is always refused by
// openPinnedRegular, never followed or opened in a way that can block. Bytes
// rewritten in place after they were verified are outside the storage
// contract: only trusted administration can write the private blobs directory,
// and every upload writes by staging and linking, never in place.
//
// The visible blobs binding is checked before any mutation and again after the
// link (or the acceptance), before the caller may commit. A name swapped
// while the upload ran could otherwise leave the digest linked in a directory
// readers no longer use, so a committed row would name unreachable bytes. See
// confirmBlobBinding for the boundary and its scope.
func publishAttachmentBlobChecked(ctx context.Context, root, blobs *os.Root, digest, staged string, size int64, evidence blobEvidence) (bool, os.FileInfo, error) {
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
		if err := acceptExistingBlob(ctx, blobs, digest, size, evidence); err != nil {
			return false, nil, err
		}
	default:
		return false, nil, err
	}
	// The link (or the acceptance of a pre-existing name) was the last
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

// acceptExistingBlob decides whether a digest name that Link found already
// there may be reused.
//
// The strict form (no evidence) reads and verifies the bytes here. The upload
// form accepts only when the name is still the very descriptor that was
// verified before the lock; holding that descriptor open makes os.SameFile an
// identity proof that survives removal and inode reuse. A name that was absent
// when the upload looked, or one that is not that descriptor now, is never
// accepted on type and size: it returns errBlobNeedsReverify so the caller can
// read it outside the lock and retry. A link or special file is refused.
func acceptExistingBlob(ctx context.Context, blobs *os.Root, digest string, size int64, evidence blobEvidence) error {
	if !evidence.checked {
		_, err := verifyExistingBlob(ctx, blobs, digest, size)
		return err
	}
	entry, err := blobs.Lstat(digest)
	if errors.Is(err, fs.ErrNotExist) {
		// The name vanished between Link and this look: a concurrent upload
		// rolled its staged file back. Let the caller verify again and retry
		// its link instead of answering a spurious storage error.
		return errBlobNeedsReverify
	}
	if err != nil {
		return err
	}
	if entry.Mode()&fs.ModeSymlink != 0 || !entry.Mode().IsRegular() {
		return fs.ErrInvalid
	}
	if evidence.file == nil {
		// The name was absent when the upload looked and appeared since. A
		// regular file of the expected size is not proof of the digest.
		return errBlobNeedsReverify
	}
	verified, err := evidence.file.Stat()
	if err != nil {
		return err
	}
	if !os.SameFile(verified, entry) {
		// The name is not the inode whose bytes were verified, so the
		// evidence is stale and the file must be read again.
		return errBlobNeedsReverify
	}
	if entry.Size() != size {
		return fmt.Errorf("existing attachment blob is %d bytes, expected %d", entry.Size(), size)
	}
	return nil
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

// verifyExistingBlob checks that the digest name holds exactly the content this
// upload staged and returns the identity of the inode it verified. It closes
// the descriptor before returning; the upload path uses openVerifiedBlob to
// keep the verified descriptor pinned instead.
func verifyExistingBlob(ctx context.Context, blobs *os.Root, digest string, size int64) (os.FileInfo, error) {
	file, info, err := openVerifiedBlob(ctx, blobs, digest, size)
	if file != nil {
		_ = file.Close()
	}
	return info, err
}

// openVerifiedBlob opens the digest name and checks that it holds exactly the
// content this upload staged: a regular file of the expected size with the
// expected SHA-256. The digest is computed from the staged bytes by
// stageAttachmentBlob, so the expected digest and size are the upload's own
// knowledge, not a value read back from the store. On success the returned
// descriptor stays open and belongs to the caller.
//
// The name is opened through openPinnedRegular, which refuses links, FIFOs and
// other special files from the entry it checks before the open, opens without
// blocking, and classifies the visible entry again after the open: a link
// swapped in behind the open is refused rather than followed, because a root
// handle resolves in-root links and the descriptor alone only says what was
// opened. A FIFO under the digest name therefore fails the upload instead of
// waiting forever for a writer. The opened descriptor is compared with both
// entries, and the file is streamed through a fixed 64 KiB buffer, so a large or
// corrupt file cannot exhaust memory and a file that grows or shrinks during
// the check is refused. The request context is consulted between chunks: the
// check is bounded by the caller's cancellation, not only by the file size,
// and never passes the context into a filesystem syscall.
//
// A regular entry that another legitimate writer withdraws and republishes
// between the directory look and the open is looked at again, at most
// blobVerifyAttempts times, still outside the session lock: the name was in
// motion, not corrupt, and answering it as a storage failure would fail an
// upload that a retry completes. Only a name that keeps changing fails closed,
// and a link, a special file, a missing name and every byte-level mismatch are
// never retried. Nothing is accepted until the descriptor that is returned has
// hashed to the digest.
func openVerifiedBlob(ctx context.Context, blobs *os.Root, digest string, size int64) (*os.File, os.FileInfo, error) {
	return openVerifiedBlobWith(ctx, blobs, digest, size, openPinnedRegular)
}

// openVerifiedBlobWith is openVerifiedBlob with the open step taken as a value.
// Production always passes openPinnedRegular, the only way a digest name is
// opened here; the parameter exists so the bounded re-verification of a name
// that changes identity between its directory look and its open can be driven
// deterministically in a test.
func openVerifiedBlobWith(ctx context.Context, blobs *os.Root, digest string, size int64, open func(*os.Root, string) (*os.File, error)) (*os.File, os.FileInfo, error) {
	var file *os.File
	for looks := 0; ; looks++ {
		var err error
		file, err = open(blobs, digest)
		if err == nil {
			break
		}
		if !errors.Is(err, errPinnedReplaced) {
			return nil, nil, err
		}
		// The name is a regular file whose inode changed while this look was
		// in flight: a withdrawal and republication by another upload. Look at
		// the name again, still outside the lock; nothing is accepted until a
		// descriptor's bytes hash to the digest.
		if looks+1 >= blobVerifyAttempts {
			return nil, nil, fmt.Errorf("%w: %s", errBlobVerifyUnstable, digest)
		}
		if err := ctx.Err(); err != nil {
			return nil, nil, err
		}
	}
	fail := func(err error) (*os.File, os.FileInfo, error) {
		_ = file.Close()
		return nil, nil, err
	}
	info, err := file.Stat()
	if err != nil {
		return fail(err)
	}
	if info.Size() != size {
		return fail(fmt.Errorf("existing attachment blob is %d bytes, expected %d", info.Size(), size))
	}
	hasher := sha256.New()
	buffer := make([]byte, 64*1024)
	var read int64
	for {
		if err := ctx.Err(); err != nil {
			return fail(err)
		}
		n, err := file.Read(buffer)
		if n > 0 {
			read += int64(n)
			if read > size {
				return fail(errors.New("existing attachment blob grew while it was verified"))
			}
			hasher.Write(buffer[:n])
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			return fail(err)
		}
	}
	if read != size {
		return fail(errors.New("existing attachment blob changed while it was verified"))
	}
	if got := hex.EncodeToString(hasher.Sum(nil)); got != digest {
		return fail(fmt.Errorf("existing attachment blob %s does not match its digest", digest))
	}
	return file, info, nil
}
