package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
)

// These fixtures pin the second session boundary of an upload: the gate before
// COMMIT must run after the last filesystem step, not before it. A login whose
// deadline passes while the publication is in flight must leave no row, no
// fresh blob and no history entry, and a digest an earlier row already names
// must not be unlinked by the refusal.

func uploadBodyDigest(body []byte) string {
	sum := sha256.Sum256(body)
	return hex.EncodeToString(sum[:])
}

// TestUploadRevalidatesSessionAfterLastFilesystemStep is the ordering fixture:
// the session retires while the fresh blob is being published, which the gate
// before the step cannot see. The last gate must observe the published name
// and refuse, withdrawing the name this upload created.
func TestUploadRevalidatesSessionAfterLastFilesystemStep(t *testing.T) {
	db, _, dir, task := taskStore(t)
	t.Setenv("TMPDIR", t.TempDir())
	body := []byte(uploadPDF + "session retired during publication")
	source := filepath.Join(t.TempDir(), "source")
	if err := os.WriteFile(source, body, 0o600); err != nil {
		t.Fatal(err)
	}
	blobPath := fixtureBlobPath(dir, uploadBodyDigest(body))

	var mu sync.Mutex
	var sawPublished []bool
	recorded := 0
	_, err := addAttachment(t.Context(), db, dir, task, "late.pdf", source, fixtureLimits(), uploadHistory{
		mu: &mu,
		revalidate: func() error {
			_, statErr := os.Lstat(blobPath)
			published := statErr == nil
			sawPublished = append(sawPublished, published)
			if published {
				return errUploadSessionGone
			}
			return nil
		},
		record: func([]taskEdit) { recorded++ },
	})
	if !errors.Is(err, errUploadSessionGone) {
		t.Fatalf("upload whose session retired during publication = %v, want errUploadSessionGone", err)
	}
	if len(sawPublished) < 2 || !sawPublished[len(sawPublished)-1] {
		t.Fatalf("session revalidations saw the blob published as %v, want the last one after the publication", sawPublished)
	}
	if rows := attachmentRows(t, t.Context(), db, task); rows != 0 {
		t.Fatalf("refused upload committed %d attachment rows", rows)
	}
	if files := blobFiles(t, dir); len(files) != 0 {
		t.Fatalf("refused upload left files %v, want the fresh name withdrawn and the staged copy removed", files)
	}
	if recorded != 0 {
		t.Fatalf("refused upload recorded %d undo entries", recorded)
	}
}

// TestUploadSessionRetiredAtCommitKeepsReferencedBlob is the referenced half:
// the bytes an earlier row still names were restored before the rows, and a
// refusal at the last boundary must leave them in place. This upload never
// unlinks a name that predates it.
func TestUploadSessionRetiredAtCommitKeepsReferencedBlob(t *testing.T) {
	db, _, dir, task := taskStore(t)
	t.Setenv("TMPDIR", t.TempDir())
	body := []byte(uploadPDF + "referenced session retirement")
	blobPath := fixtureBlobPath(dir, uploadBodyDigest(body))

	first := filepath.Join(t.TempDir(), "first")
	if err := os.WriteFile(first, body, 0o600); err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	if _, err := addAttachment(t.Context(), db, dir, task, "first.pdf", first, fixtureLimits(), uploadHistory{
		mu:     &mu,
		record: func([]taskEdit) {},
	}); err != nil {
		t.Fatalf("first upload: %v", err)
	}
	// A surviving row names the digest while its file is missing, so the
	// second upload has to restore it.
	if err := os.Remove(blobPath); err != nil {
		t.Fatal(err)
	}

	second := filepath.Join(t.TempDir(), "second")
	if err := os.WriteFile(second, body, 0o600); err != nil {
		t.Fatal(err)
	}
	recorded := 0
	_, err := addAttachment(t.Context(), db, dir, task, "second.pdf", second, fixtureLimits(), uploadHistory{
		mu: &mu,
		revalidate: func() error {
			if _, statErr := os.Lstat(blobPath); statErr == nil {
				return errUploadSessionGone
			}
			return nil
		},
		record: func([]taskEdit) { recorded++ },
	})
	if !errors.Is(err, errUploadSessionGone) {
		t.Fatalf("upload whose session retired after the restore = %v, want errUploadSessionGone", err)
	}
	restored, readErr := os.ReadFile(blobPath)
	if readErr != nil || !bytes.Equal(restored, body) {
		t.Fatalf("refusal removed or changed the referenced blob: %q %v", restored, readErr)
	}
	if rows := attachmentRows(t, t.Context(), db, task); rows != 1 {
		t.Fatalf("refused upload left %d attachment rows, want the earlier one only", rows)
	}
	if recorded != 0 {
		t.Fatalf("refused upload recorded %d undo entries", recorded)
	}
}

// TestFinishAttachmentCommitRevalidatesSessionAfterLastStep pins the same
// ordering at the commit boundary itself: the session gate runs after the last
// filesystem step, a fresh name is withdrawn before COMMIT is attempted, and
// an already-referenced name (no withdraw) is left alone.
func TestFinishAttachmentCommitRevalidatesSessionAfterLastStep(t *testing.T) {
	stepped := false
	withdrawn := false
	rec := &commitRecorder{}
	session := func() error {
		if !stepped {
			t.Fatal("the session was revalidated before the last filesystem step")
		}
		return errUploadSessionGone
	}
	err := finishAttachmentCommit(context.Background(), rec, func() error {
		stepped = true
		return nil
	}, session, func() { withdrawn = true })
	if !errors.Is(err, errUploadSessionGone) {
		t.Fatalf("finishAttachmentCommit = %v, want errUploadSessionGone", err)
	}
	if rec.commits != 0 {
		t.Fatalf("finishAttachmentCommit committed %d times after the session retired", rec.commits)
	}
	if !withdrawn {
		t.Fatal("the fresh name this upload created was not withdrawn before COMMIT")
	}

	rec = &commitRecorder{}
	if err := finishAttachmentCommit(context.Background(), rec, nil, session, nil); !errors.Is(err, errUploadSessionGone) {
		t.Fatalf("referenced path = %v, want errUploadSessionGone", err)
	}
	if rec.commits != 0 {
		t.Fatalf("referenced path committed %d times after the session retired", rec.commits)
	}
}

// failingCommitter reports a COMMIT that returned an error, the one boundary
// whose outcome is unknown.
type failingCommitter struct{}

func (failingCommitter) Commit() error { return errors.New("commit failed") }

// TestFinishAttachmentCommitDoesNotWithdrawAfterCommitAttempt keeps the
// cleanup rule: a name may be withdrawn before COMMIT is attempted, never
// after. An I/O error from COMMIT can leave the transaction either way, so the
// published bytes must stay for a row the store may have kept.
func TestFinishAttachmentCommitDoesNotWithdrawAfterCommitAttempt(t *testing.T) {
	withdrawn := false
	live := func() error { return nil }
	err := finishAttachmentCommit(context.Background(), failingCommitter{}, nil, live, func() { withdrawn = true })
	if err == nil {
		t.Fatal("a failed COMMIT was reported as success")
	}
	if withdrawn {
		t.Fatal("withdraw ran after COMMIT was attempted")
	}
}
