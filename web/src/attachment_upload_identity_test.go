package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

// These fixtures pin the identity rule for a digest name that already exists:
// a regular file of the expected size is not proof of the digest. Only the
// opened descriptor that was verified may be accepted, and a name that was
// absent when the upload looked is verified again before it is reused.

func verifyFixtureBlobs(t *testing.T) (root, blobs *os.Root, dir string) {
	t.Helper()
	dir = t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, attachmentBlobDir), 0o700); err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = root.Close() })
	blobs, err = attachmentBlobs(root)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = blobs.Close() })
	return root, blobs, dir
}

func stageFixtureDigest(t *testing.T, blobs *os.Root, body []byte) (digest, staged string, size int64) {
	t.Helper()
	source := filepath.Join(t.TempDir(), "source")
	if err := os.WriteFile(source, body, 0o600); err != nil {
		t.Fatal(err)
	}
	digest, size, staged, _, err := stageAttachmentBlob(blobs, source, 0)
	if err != nil {
		t.Fatalf("stage fixture: %v", err)
	}
	sum := sha256.Sum256(body)
	if want := hex.EncodeToString(sum[:]); digest != want {
		t.Fatalf("staged digest = %s, want %s", digest, want)
	}
	return digest, staged, size
}

func fixtureBlobPath(dir, digest string) string {
	return filepath.Join(dir, attachmentBlobDir, digest)
}

func corruptSameSize(t *testing.T, body []byte) []byte {
	t.Helper()
	corrupted := append([]byte(nil), body...)
	corrupted[len(corrupted)/2] ^= 0xff
	return corrupted
}

// TestAttachmentPublishRefusesUnverifiedAppearedDigest: the name was absent
// when the upload looked and a same-size file appeared since. Its size and
// type are not proof; publishing must ask for a re-verification instead of
// accepting it, and the appeared file must stay untouched.
func TestAttachmentPublishRefusesUnverifiedAppearedDigest(t *testing.T) {
	root, blobs, dir := verifyFixtureBlobs(t)
	body := []byte(uploadPDF + "appeared digest probe")
	digest, staged, size := stageFixtureDigest(t, blobs, body)
	corrupted := corruptSameSize(t, body)
	if err := os.WriteFile(fixtureBlobPath(dir, digest), corrupted, 0o600); err != nil {
		t.Fatal(err)
	}

	_, _, err := publishAttachmentBlobChecked(context.Background(), root, blobs, digest, staged, size, blobEvidence{checked: true})
	if !errors.Is(err, errBlobNeedsReverify) {
		t.Fatalf("publish of an unverified appeared digest = %v, want errBlobNeedsReverify", err)
	}
	if got, err := os.ReadFile(fixtureBlobPath(dir, digest)); err != nil || !bytes.Equal(got, corrupted) {
		t.Fatalf("appeared digest was changed: %q %v", got, err)
	}
	if _, err := blobs.Lstat(staged); err != nil {
		t.Fatalf("refused publish consumed the staged file: %v", err)
	}
}

// TestAttachmentPublishReverifiesAndAcceptsAppearedDigest is the other half of
// the same rule: once the appeared name is verified outside the lock, the
// retry may deduplicate onto it. A concurrent Go writer of the same bytes is
// therefore not lost.
func TestAttachmentPublishReverifiesAndAcceptsAppearedDigest(t *testing.T) {
	root, blobs, dir := verifyFixtureBlobs(t)
	body := []byte(uploadPDF + "correct appeared digest probe")
	digest, staged, size := stageFixtureDigest(t, blobs, body)
	if err := os.WriteFile(fixtureBlobPath(dir, digest), body, 0o600); err != nil {
		t.Fatal(err)
	}

	if _, _, err := publishAttachmentBlobChecked(context.Background(), root, blobs, digest, staged, size, blobEvidence{checked: true}); !errors.Is(err, errBlobNeedsReverify) {
		t.Fatalf("publish of an unverified appeared digest = %v, want errBlobNeedsReverify", err)
	}
	evidence, err := checkAttachmentBlob(context.Background(), blobs, digest, size)
	if err != nil {
		t.Fatalf("re-verify the appeared digest: %v", err)
	}
	created, _, err := publishAttachmentBlobChecked(context.Background(), root, blobs, digest, staged, size, evidence)
	if err != nil {
		t.Fatalf("publish after re-verification: %v", err)
	}
	if created {
		t.Fatal("re-verified digest reported as created")
	}
	if _, err := blobs.Lstat(staged); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("deduplicated publish left the staged file: %v", err)
	}
}

// TestAttachmentPublishRefusesReplacedVerifiedDigest: the upload verified a
// descriptor, and the name was replaced by another regular file of the same
// size before publication. The pinned identity no longer matches, so the
// publish must ask for a re-verification rather than adopting the replacement.
func TestAttachmentPublishRefusesReplacedVerifiedDigest(t *testing.T) {
	root, blobs, dir := verifyFixtureBlobs(t)
	body := []byte(uploadPDF + "replaced digest probe")
	digest, staged, size := stageFixtureDigest(t, blobs, body)
	if err := os.WriteFile(fixtureBlobPath(dir, digest), body, 0o600); err != nil {
		t.Fatal(err)
	}
	evidence, err := checkAttachmentBlob(context.Background(), blobs, digest, size)
	if err != nil {
		t.Fatalf("verify the original digest: %v", err)
	}
	if err := os.Remove(fixtureBlobPath(dir, digest)); err != nil {
		t.Fatal(err)
	}
	corrupted := corruptSameSize(t, body)
	if err := os.WriteFile(fixtureBlobPath(dir, digest), corrupted, 0o600); err != nil {
		t.Fatal(err)
	}

	if _, _, err := publishAttachmentBlobChecked(context.Background(), root, blobs, digest, staged, size, evidence); !errors.Is(err, errBlobNeedsReverify) {
		t.Fatalf("publish over a replaced digest = %v, want errBlobNeedsReverify", err)
	}
	if got, err := os.ReadFile(fixtureBlobPath(dir, digest)); err != nil || !bytes.Equal(got, corrupted) {
		t.Fatalf("replaced digest was changed: %q %v", got, err)
	}
}

// TestAttachmentPublishAcceptsUnchangedVerifiedDigest keeps the successful
// deduplication path intact: the verified descriptor is still the file under
// the digest name, so the staged copy is consumed without reading it again.
func TestAttachmentPublishAcceptsUnchangedVerifiedDigest(t *testing.T) {
	root, blobs, dir := verifyFixtureBlobs(t)
	body := []byte(uploadPDF + "verified digest probe")
	digest, staged, size := stageFixtureDigest(t, blobs, body)
	if err := os.WriteFile(fixtureBlobPath(dir, digest), body, 0o600); err != nil {
		t.Fatal(err)
	}
	evidence, err := checkAttachmentBlob(context.Background(), blobs, digest, size)
	if err != nil {
		t.Fatalf("verify the original digest: %v", err)
	}
	created, _, err := publishAttachmentBlobChecked(context.Background(), root, blobs, digest, staged, size, evidence)
	if err != nil {
		t.Fatalf("publish over an unchanged verified digest: %v", err)
	}
	if created {
		t.Fatal("unchanged verified digest reported as created")
	}
	if got, err := os.ReadFile(fixtureBlobPath(dir, digest)); err != nil || !bytes.Equal(got, body) {
		t.Fatalf("verified digest was changed: %q %v", got, err)
	}
}

// TestCheckAttachmentBlobTreatsMissingNameAsAbsent pins the rollback case: a
// digest name that is gone when the check looks (or that a concurrent upload
// unlinks between the directory look and the open) is absence, not a storage
// failure. The upload's own link then decides, instead of answering 500.
func TestCheckAttachmentBlobTreatsMissingNameAsAbsent(t *testing.T) {
	_, blobs, _ := verifyFixtureBlobs(t)
	body := []byte(uploadPDF + "missing digest probe")
	digest, _, size := stageFixtureDigest(t, blobs, body)

	evidence, err := checkAttachmentBlob(context.Background(), blobs, digest, size)
	if err != nil {
		t.Fatalf("check a missing digest name: %v, want absence", err)
	}
	defer evidence.close()
	if !evidence.checked {
		t.Fatal("missing digest name was not recorded as checked")
	}
	if evidence.file != nil {
		t.Fatal("missing digest name pinned a descriptor")
	}
}
