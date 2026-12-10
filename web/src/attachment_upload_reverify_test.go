package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"testing"
)

// These fixtures pin the lookup race between two uploads of the same bytes: a
// digest name that is a regular file when its directory entry is checked and a
// different regular file when it is opened. That is exactly what a concurrent
// writer's withdrawal and republication looks like, and the verification must
// look again instead of answering a storage failure. A link, a special file
// and a byte-level mismatch stay refusals, and no look may accept a name
// without hashing it.

// TestPinnedEntryConflictClassifiesIdentityChange keeps the classification
// exact: only two regular inodes that differ are "look again"; a link, a
// directory and an unchanged entry are decided from real metadata.
func TestPinnedEntryConflictClassifiesIdentityChange(t *testing.T) {
	dir := t.TempDir()
	for name, body := range map[string]string{"first": "first body", "second": "other body"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	firstInfo, err := os.Lstat(filepath.Join(dir, "first"))
	if err != nil {
		t.Fatal(err)
	}
	secondInfo, err := os.Lstat(filepath.Join(dir, "second"))
	if err != nil {
		t.Fatal(err)
	}
	if firstInfo.Size() != secondInfo.Size() {
		t.Fatal("fixture needs two entries of the same size")
	}
	if err := pinnedEntryConflict(firstInfo, firstInfo); err != nil {
		t.Fatalf("unchanged entry = %v, want nil", err)
	}
	if err := pinnedEntryConflict(firstInfo, secondInfo); !errors.Is(err, errPinnedReplaced) {
		t.Fatalf("same-size regular entry of another inode = %v, want errPinnedReplaced", err)
	}

	link := filepath.Join(dir, "link")
	if err := os.Symlink("first", link); err != nil {
		t.Fatal(err)
	}
	linkInfo, err := os.Lstat(link)
	if err != nil {
		t.Fatal(err)
	}
	if err := pinnedEntryConflict(firstInfo, linkInfo); !errors.Is(err, fs.ErrInvalid) {
		t.Fatalf("opened link = %v, want fs.ErrInvalid", err)
	}
	if err := pinnedEntryConflict(linkInfo, firstInfo); !errors.Is(err, fs.ErrInvalid) {
		t.Fatalf("checked entry is a link = %v, want fs.ErrInvalid", err)
	}
	subdir := filepath.Join(dir, "subdir")
	if err := os.Mkdir(subdir, 0o700); err != nil {
		t.Fatal(err)
	}
	subInfo, err := os.Lstat(subdir)
	if err != nil {
		t.Fatal(err)
	}
	if err := pinnedEntryConflict(firstInfo, subInfo); !errors.Is(err, fs.ErrInvalid) {
		t.Fatalf("opened directory = %v, want fs.ErrInvalid", err)
	}
}

// publishedDigestName stages body and publishes it under its digest name, so a
// verification has a complete existing blob to look at.
func publishedDigestName(t *testing.T) (blobs *os.Root, dir, digest string, size int64, body []byte, staged string) {
	t.Helper()
	_, blobs, dir = verifyFixtureBlobs(t)
	body = []byte(uploadPDF + "identity change probe")
	digest, staged, size = stageFixtureDigest(t, blobs, body)
	if err := os.WriteFile(fixtureBlobPath(dir, digest), body, 0o600); err != nil {
		t.Fatal(err)
	}
	return blobs, dir, digest, size, body, staged
}

// TestOpenVerifiedBlobReverifiesRegularIdentityChange is the withdrawal and
// republication fixture: the first look reaches a regular entry but the open
// lands on another regular inode. The verification must look at the name
// again, accept only the descriptor whose bytes hash to the digest, and return
// that descriptor pinned.
func TestOpenVerifiedBlobReverifiesRegularIdentityChange(t *testing.T) {
	blobs, _, digest, size, body, _ := publishedDigestName(t)
	looks := 0
	open := func(blobs *os.Root, name string) (*os.File, error) {
		looks++
		if looks == 1 {
			// The name changed between its directory look and its open.
			return nil, errPinnedReplaced
		}
		return openPinnedRegular(blobs, name)
	}
	file, info, err := openVerifiedBlobWith(context.Background(), blobs, digest, size, open)
	if err != nil {
		t.Fatalf("verification of a name republished in flight = %v, want success", err)
	}
	defer file.Close()
	if looks != 2 {
		t.Fatalf("verification looked %d times, want the name looked at again once", looks)
	}
	onDisk, err := blobs.Stat(digest)
	if err != nil {
		t.Fatal(err)
	}
	if !os.SameFile(info, onDisk) {
		t.Fatal("verification returned a descriptor that is not the digest name")
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		t.Fatal(err)
	}
	got, err := io.ReadAll(file)
	if err != nil {
		t.Fatal(err)
	}
	want := sha256.Sum256(body)
	if hex.EncodeToString(want[:]) != digest || !bytes.Equal(got, body) {
		t.Fatalf("verified bytes are not the digest content: %x", sha256.Sum256(got))
	}
}

// TestOpenVerifiedBlobFailsClosedOnRepeatedIdentityChange bounds the retry: a
// name that keeps changing is refused after the same small number of looks as
// the commit retry, never looped forever.
func TestOpenVerifiedBlobFailsClosedOnRepeatedIdentityChange(t *testing.T) {
	blobs, _, digest, size, _, _ := publishedDigestName(t)
	looks := 0
	open := func(*os.Root, string) (*os.File, error) {
		looks++
		return nil, errPinnedReplaced
	}
	_, _, err := openVerifiedBlobWith(context.Background(), blobs, digest, size, open)
	if !errors.Is(err, errBlobVerifyUnstable) {
		t.Fatalf("verification of a name that keeps changing = %v, want errBlobVerifyUnstable", err)
	}
	if looks != blobVerifyAttempts {
		t.Fatalf("verification looked %d times, want the bound %d", looks, blobVerifyAttempts)
	}
}

// TestOpenVerifiedBlobDoesNotRetryRefusals keeps the refusals refusals: a link
// or special file is not looked at again, and a same-size file with the wrong
// bytes is not either. Retrying those would turn a refusal into a loop.
func TestOpenVerifiedBlobDoesNotRetryRefusals(t *testing.T) {
	blobs, dir, digest, size, body, _ := publishedDigestName(t)

	looks := 0
	open := func(*os.Root, string) (*os.File, error) {
		looks++
		return nil, fs.ErrInvalid
	}
	if _, _, err := openVerifiedBlobWith(context.Background(), blobs, digest, size, open); !errors.Is(err, fs.ErrInvalid) || errors.Is(err, errBlobVerifyUnstable) {
		t.Fatalf("verification of a refused entry = %v, want a plain fs.ErrInvalid", err)
	}
	if looks != 1 {
		t.Fatalf("a refused entry was opened %d times, want 1", looks)
	}

	// Same size, different bytes: a digest mismatch, not a name in motion.
	if err := os.WriteFile(fixtureBlobPath(dir, digest), corruptSameSize(t, body), 0o600); err != nil {
		t.Fatal(err)
	}
	looks = 0
	open = func(blobs *os.Root, name string) (*os.File, error) {
		looks++
		return openPinnedRegular(blobs, name)
	}
	_, _, err := openVerifiedBlobWith(context.Background(), blobs, digest, size, open)
	if err == nil || errors.Is(err, errBlobVerifyUnstable) || errors.Is(err, errBlobNeedsReverify) {
		t.Fatalf("verification of a same-size wrong digest = %v, want a plain refusal", err)
	}
	if looks != 1 {
		t.Fatalf("a digest mismatch was opened %d times, want 1", looks)
	}

	// A name that disappears after a conflict is absence, not an unstable
	// name: checkAttachmentBlob turns this into "absent" and this upload's
	// own link decides, exactly as before.
	looks = 0
	open = func(*os.Root, string) (*os.File, error) {
		looks++
		if looks == 1 {
			return nil, errPinnedReplaced
		}
		return nil, fs.ErrNotExist
	}
	if _, _, err := openVerifiedBlobWith(context.Background(), blobs, digest, size, open); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("vanished name after a conflict = %v, want fs.ErrNotExist", err)
	}
	if looks != 2 {
		t.Fatalf("a vanished name was looked at %d times, want 2", looks)
	}
}
