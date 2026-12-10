//go:build unix

package main

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

// The fixtures below move a digest name between its first directory look and
// the open. os.Root resolves in-root links, so the open can land on the link
// target's regular inode while the name itself has already become a link. The
// visible entry is what the store must classify: a link is a refusal, never a
// retryable regular replacement, and a regular replacement stays recoverable.

// symlinkSwappedAtOpen returns an open step that withdraws name, makes it a
// link to target inside the same pinned root, and then opens it exactly as the
// production open does. The first look therefore saw a regular entry while the
// visible name at open and at the late check is a link.
func symlinkSwappedAtOpen(t *testing.T, blobs *os.Root, name, target string) func(string) (*os.File, error) {
	t.Helper()
	return func(string) (*os.File, error) {
		if err := blobs.Remove(name); err != nil {
			t.Fatalf("withdraw %s before the swap: %v", name, err)
		}
		if err := blobs.Symlink(target, name); err != nil {
			t.Fatalf("link %s to %s: %v", name, target, err)
		}
		return blobs.OpenFile(name, os.O_RDONLY|syscall.O_NONBLOCK|syscall.O_NOFOLLOW, 0)
	}
}

// TestOpenPinnedRegularRefusesSymlinkToSameInode pins the case the descriptor
// cannot see: the link resolves to the very inode the first Lstat accepted, so
// the opened descriptor and the checked entry still agree. The visible name is
// a link, however, and must be refused as such, not adopted.
func TestOpenPinnedRegularRefusesSymlinkToSameInode(t *testing.T) {
	_, blobs, dir := verifyFixtureBlobs(t)
	body := []byte(uploadPDF + "link to the opened inode")
	payload := filepath.Join(dir, attachmentBlobDir, "payload")
	if err := os.WriteFile(payload, body, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(payload, fixtureBlobPath(dir, "digest")); err != nil {
		t.Fatal(err)
	}

	file, err := openPinnedRegularWith(blobs, "digest", symlinkSwappedAtOpen(t, blobs, "digest", "payload"))
	if file != nil {
		_ = file.Close()
		t.Fatal("a link visible at the open was adopted")
	}
	if !errors.Is(err, fs.ErrInvalid) || errors.Is(err, errPinnedReplaced) {
		t.Fatalf("opening a name that became a link = %v, want fs.ErrInvalid, not a retryable replacement", err)
	}
	info, lerr := blobs.Lstat("digest")
	if lerr != nil || info.Mode()&fs.ModeSymlink == 0 {
		t.Fatalf("fixture link was changed: %v %v", info, lerr)
	}
	if got, rerr := os.ReadFile(payload); rerr != nil || string(got) != string(body) {
		t.Fatalf("fixture target was changed: %q %v", got, rerr)
	}
}

// TestOpenPinnedRegularRefusesSymlinkToOtherRegular is the other-inode half:
// without the late look the descriptor belongs to another regular file and the
// old classification would retry the name. A link stays a refusal no matter
// what it resolves to.
func TestOpenPinnedRegularRefusesSymlinkToOtherRegular(t *testing.T) {
	_, blobs, dir := verifyFixtureBlobs(t)
	body := []byte(uploadPDF + "link to another inode")
	payload := filepath.Join(dir, attachmentBlobDir, "payload")
	other := filepath.Join(dir, attachmentBlobDir, "other")
	if err := os.WriteFile(payload, body, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(other, corruptSameSize(t, body), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(payload, fixtureBlobPath(dir, "digest")); err != nil {
		t.Fatal(err)
	}

	file, err := openPinnedRegularWith(blobs, "digest", symlinkSwappedAtOpen(t, blobs, "digest", "other"))
	if file != nil {
		_ = file.Close()
		t.Fatal("a link to another inode was adopted")
	}
	if !errors.Is(err, fs.ErrInvalid) || errors.Is(err, errPinnedReplaced) {
		t.Fatalf("opening a name that became a link to another inode = %v, want fs.ErrInvalid, not a retryable replacement", err)
	}
}

// TestOpenVerifiedBlobDoesNotRetryVisibleSymlink checks the verification layer:
// a visible link is refused on the first look and is not run through the
// bounded re-verification that exists for legitimate regular replacements.
func TestOpenVerifiedBlobDoesNotRetryVisibleSymlink(t *testing.T) {
	blobs, dir, digest, size, _, _ := publishedDigestName(t)
	payload := filepath.Join(dir, attachmentBlobDir, "payload")
	if err := os.Link(fixtureBlobPath(dir, digest), payload); err != nil {
		t.Fatal(err)
	}
	looks := 0
	open := func(blobs *os.Root, name string) (*os.File, error) {
		looks++
		return openPinnedRegularWith(blobs, name, symlinkSwappedAtOpen(t, blobs, name, "payload"))
	}
	if _, _, err := openVerifiedBlobWith(context.Background(), blobs, digest, size, open); !errors.Is(err, fs.ErrInvalid) || errors.Is(err, errPinnedReplaced) || errors.Is(err, errBlobVerifyUnstable) {
		t.Fatalf("verification of a name that became a link = %v, want a plain fs.ErrInvalid", err)
	}
	if looks != 1 {
		t.Fatalf("a visible link was looked at %d times, want 1", looks)
	}
}

// TestOpenPinnedRegularReverifiesRegularReplacement keeps the legitimate race
// recoverable: a regular name withdrawn and republished by another upload is
// errPinnedReplaced, and the verification layer then accepts the fresh
// descriptor whose bytes hash to the digest.
func TestOpenPinnedRegularReverifiesRegularReplacement(t *testing.T) {
	blobs, _, digest, size, body, _ := publishedDigestName(t)
	// The old inode stays open across the withdrawal so the replacement is a
	// different inode even if the file system would immediately reuse it.
	replace := func(name string) (*os.File, error) {
		hold, err := blobs.Open(name)
		if err != nil {
			return nil, err
		}
		defer hold.Close()
		if err := blobs.Remove(name); err != nil {
			return nil, err
		}
		f, err := blobs.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if err != nil {
			return nil, err
		}
		if _, err := f.Write(body); err != nil {
			_ = f.Close()
			return nil, err
		}
		if err := f.Close(); err != nil {
			return nil, err
		}
		return blobs.Open(name)
	}

	if file, err := openPinnedRegularWith(blobs, digest, func(name string) (*os.File, error) {
		return replace(name)
	}); file != nil || !errors.Is(err, errPinnedReplaced) {
		if file != nil {
			_ = file.Close()
		}
		t.Fatalf("opening over a republished regular entry = %v, want errPinnedReplaced", err)
	}

	first := true
	looks := 0
	open := func(blobs *os.Root, name string) (*os.File, error) {
		looks++
		if first {
			first = false
			return openPinnedRegularWith(blobs, name, func(string) (*os.File, error) {
				return replace(name)
			})
		}
		return openPinnedRegular(blobs, name)
	}
	file, info, err := openVerifiedBlobWith(context.Background(), blobs, digest, size, open)
	if err != nil {
		t.Fatalf("verification of a republished regular entry: %v", err)
	}
	defer file.Close()
	if looks != 2 {
		t.Fatalf("verification looked %d times, want the replacement looked at again once", looks)
	}
	current, err := blobs.Lstat(digest)
	if err != nil || !os.SameFile(info, current) {
		t.Fatalf("verification did not return the visible regular entry: %v %v", info, err)
	}
}

// danglingSymlinkSwappedAtOpen returns an open step that withdraws name, makes
// it a link to a target that does not exist inside the same pinned root, and
// then opens it exactly as the production open does. A root handle resolves
// in-root links, so the open of the link reports fs.ErrNotExist even though the
// name is still there: the fixture pins the failure that looks like absence.
func danglingSymlinkSwappedAtOpen(t *testing.T, blobs *os.Root, name, target string) func(string) (*os.File, error) {
	t.Helper()
	return func(string) (*os.File, error) {
		if err := blobs.Remove(name); err != nil {
			t.Fatalf("withdraw %s before the swap: %v", name, err)
		}
		if err := blobs.Symlink(target, name); err != nil {
			t.Fatalf("link %s to %s: %v", name, target, err)
		}
		file, err := blobs.OpenFile(name, os.O_RDONLY|syscall.O_NONBLOCK|syscall.O_NOFOLLOW, 0)
		if !errors.Is(err, fs.ErrNotExist) {
			t.Fatalf("opening dangling link %s = %v, want the fixture's fs.ErrNotExist", name, err)
		}
		return file, err
	}
}

// TestOpenPinnedRegularRefusesDanglingSymlinkAtOpen pins the open-failure half
// of the visible-entry rule. The name was a regular file at the first look and
// is a link to a missing target at the open, so the open reports fs.ErrNotExist
// for a name that never disappeared. That answer must stay a refusal: reading
// it as absence would let the upload publish over a link instead of rejecting
// it, and reading it as errPinnedReplaced would retry a refusal.
func TestOpenPinnedRegularRefusesDanglingSymlinkAtOpen(t *testing.T) {
	_, blobs, dir := verifyFixtureBlobs(t)
	body := []byte(uploadPDF + "dangling link at the open")
	if err := os.WriteFile(fixtureBlobPath(dir, "digest"), body, 0o600); err != nil {
		t.Fatal(err)
	}

	file, err := openPinnedRegularWith(blobs, "digest", danglingSymlinkSwappedAtOpen(t, blobs, "digest", "gone"))
	if file != nil {
		_ = file.Close()
		t.Fatal("a name that became a dangling link was opened")
	}
	if !errors.Is(err, fs.ErrInvalid) || errors.Is(err, fs.ErrNotExist) || errors.Is(err, errPinnedReplaced) {
		t.Fatalf("opening a name that became a dangling link = %v, want fs.ErrInvalid, not absence or a retryable replacement", err)
	}
	info, lerr := blobs.Lstat("digest")
	if lerr != nil || info.Mode()&fs.ModeSymlink == 0 {
		t.Fatalf("fixture link was changed: %v %v", info, lerr)
	}
}

// TestOpenVerifiedBlobDoesNotRetryDanglingSymlink is the verification layer's
// half: the refusal that the failed open only looks like absence must not be
// run through the bounded re-verification that exists for legitimate regular
// replacements, because no retry can turn a link into a blob.
func TestOpenVerifiedBlobDoesNotRetryDanglingSymlink(t *testing.T) {
	blobs, _, digest, size, _, _ := publishedDigestName(t)
	looks := 0
	open := func(blobs *os.Root, name string) (*os.File, error) {
		looks++
		return openPinnedRegularWith(blobs, name, danglingSymlinkSwappedAtOpen(t, blobs, name, "gone"))
	}
	if _, _, err := openVerifiedBlobWith(context.Background(), blobs, digest, size, open); !errors.Is(err, fs.ErrInvalid) || errors.Is(err, errPinnedReplaced) || errors.Is(err, errBlobVerifyUnstable) {
		t.Fatalf("verification of a name that became a dangling link = %v, want a plain fs.ErrInvalid", err)
	}
	if looks != 1 {
		t.Fatalf("a dangling link was looked at %d times, want 1", looks)
	}
}

// TestOpenPinnedRegularReverifiesReplacementAfterFailedOpen keeps the ordinary
// race recoverable on the failure path too: the open found the name gone, but
// another upload republished it as a regular file before the late look. That is
// errPinnedReplaced, so the verification looks once more and accepts the
// descriptor whose bytes hash to the digest.
func TestOpenPinnedRegularReverifiesReplacementAfterFailedOpen(t *testing.T) {
	blobs, _, digest, size, body, _ := publishedDigestName(t)
	republish := func(name string) (*os.File, error) {
		// The old inode stays open across the withdrawal so the replacement
		// is a different inode even if the file system would reuse it.
		hold, err := blobs.Open(name)
		if err != nil {
			return nil, err
		}
		defer hold.Close()
		if err := blobs.Remove(name); err != nil {
			return nil, err
		}
		f, err := blobs.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if err != nil {
			return nil, err
		}
		if _, err := f.Write(body); err != nil {
			_ = f.Close()
			return nil, err
		}
		if err := f.Close(); err != nil {
			return nil, err
		}
		// The open this step stands in for ran while the name was gone.
		return nil, fs.ErrNotExist
	}

	if file, err := openPinnedRegularWith(blobs, digest, republish); file != nil || !errors.Is(err, errPinnedReplaced) {
		if file != nil {
			_ = file.Close()
		}
		t.Fatalf("opening over a republished regular entry after a failed open = %v, want errPinnedReplaced", err)
	}

	first := true
	looks := 0
	open := func(blobs *os.Root, name string) (*os.File, error) {
		looks++
		if first {
			first = false
			return openPinnedRegularWith(blobs, name, republish)
		}
		return openPinnedRegular(blobs, name)
	}
	file, info, err := openVerifiedBlobWith(context.Background(), blobs, digest, size, open)
	if err != nil {
		t.Fatalf("verification of a name republished after a failed open: %v", err)
	}
	defer file.Close()
	if looks != 2 {
		t.Fatalf("verification looked %d times, want the replacement looked at again once", looks)
	}
	current, err := blobs.Lstat(digest)
	if err != nil || !os.SameFile(info, current) {
		t.Fatalf("verification did not return the visible regular entry: %v %v", info, err)
	}
}

// TestOpenPinnedRegularKeepsAbsenceWhenOpenFails is the regression guard for
// the old answer: a name that is really gone when the open runs is absence, not
// a refusal. The late look classifies what is visible and must not turn the
// rollback of a concurrent upload into a failed one.
func TestOpenPinnedRegularKeepsAbsenceWhenOpenFails(t *testing.T) {
	_, blobs, dir := verifyFixtureBlobs(t)
	body := []byte(uploadPDF + "withdrawn before the open")
	if err := os.WriteFile(fixtureBlobPath(dir, "digest"), body, 0o600); err != nil {
		t.Fatal(err)
	}
	withdraw := func(name string) (*os.File, error) {
		if err := blobs.Remove(name); err != nil {
			t.Fatalf("withdraw %s before the open: %v", name, err)
		}
		file, err := blobs.Open(name)
		if !errors.Is(err, fs.ErrNotExist) {
			t.Fatalf("opening withdrawn %s = %v, want fs.ErrNotExist from the fixture", name, err)
		}
		return file, err
	}
	file, err := openPinnedRegularWith(blobs, "digest", withdraw)
	if file != nil {
		_ = file.Close()
		t.Fatal("a withdrawn name was opened")
	}
	if !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("opening a name withdrawn before the open = %v, want fs.ErrNotExist", err)
	}
}

// TestOpenPinnedRegularTreatsDisappearanceAfterOpenAsAbsence pins the rollback
// case: when the name is withdrawn after the descriptor was opened, the answer
// is absence, not an adopted descriptor whose name no longer exists.
func TestOpenPinnedRegularTreatsDisappearanceAfterOpenAsAbsence(t *testing.T) {
	_, blobs, dir := verifyFixtureBlobs(t)
	body := []byte(uploadPDF + "withdrawn after the open")
	if err := os.WriteFile(fixtureBlobPath(dir, "digest"), body, 0o600); err != nil {
		t.Fatal(err)
	}
	open := func(name string) (*os.File, error) {
		f, err := blobs.Open(name)
		if err != nil {
			return nil, err
		}
		if err := blobs.Remove(name); err != nil {
			_ = f.Close()
			t.Fatalf("withdraw %s after the open: %v", name, err)
		}
		return f, nil
	}
	file, err := openPinnedRegularWith(blobs, "digest", open)
	if file != nil {
		_ = file.Close()
		t.Fatal("a descriptor whose name vanished was adopted")
	}
	if !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("opening a name withdrawn after the open = %v, want fs.ErrNotExist", err)
	}
}
