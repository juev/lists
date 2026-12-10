package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"testing"
)

// TestAttachmentBlobWritesStayInVettedDirectory pins the blobs directory for
// the whole storage stage. The visible "blobs" entry is replaced with a
// harmless disposable directory after the directory has been vetted: staging
// must still land in the vetted (renamed) directory, and publishing must fail
// closed instead of writing into or deduplicating against the replacement.
func TestAttachmentBlobWritesStayInVettedDirectory(t *testing.T) {
	dataDir := t.TempDir()
	vetted := filepath.Join(dataDir, attachmentBlobDir)
	if err := os.Mkdir(vetted, 0o700); err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	blobs, err := attachmentBlobs(root)
	if err != nil {
		t.Fatalf("vet the plain blobs directory: %v", err)
	}
	defer blobs.Close()

	// Move the vetted directory aside and point the visible name at a
	// disposable directory this upload never vetted. Both directories stay
	// inside the test's own scratch space; nothing outside is touched.
	renamed := filepath.Join(dataDir, "vetted-before-replacement")
	if err := os.Rename(vetted, renamed); err != nil {
		t.Fatal(err)
	}
	disposable := filepath.Join(dataDir, "disposable")
	if err := os.Mkdir(disposable, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("disposable", vetted); err != nil {
		t.Fatal(err)
	}

	body := []byte(uploadPDF + "pinned directory probe")
	source := filepath.Join(t.TempDir(), "source")
	if err := os.WriteFile(source, body, 0o600); err != nil {
		t.Fatal(err)
	}
	digest, size, staged, head, err := stageAttachmentBlob(blobs, source, 0)
	if err != nil {
		t.Fatalf("stage into the vetted directory: %v", err)
	}
	if len(head) == 0 || head[0] != '%' {
		t.Fatalf("staged header = %q, want the PDF prefix", head)
	}
	if size != int64(len(body)) {
		t.Fatalf("staged size = %d, want %d", size, len(body))
	}
	sum := sha256.Sum256(body)
	if digest != hex.EncodeToString(sum[:]) {
		t.Fatalf("staged digest = %s, want %s", digest, hex.EncodeToString(sum[:]))
	}
	if entries := readDirNames(t, disposable); len(entries) != 0 {
		t.Fatalf("staging followed the replaced visible blobs name: %v", entries)
	}
	if entries := readDirNames(t, renamed); !equalNames(entries, []string{staged}) {
		t.Fatalf("vetted directory holds %v, want only the staged file", entries)
	}

	// The visible binding no longer names the vetted directory: publishing the
	// digest must fail closed, and the replacement must stay untouched.
	if _, _, err := publishAttachmentBlob(context.Background(), root, blobs, digest, staged, size); err == nil {
		t.Fatal("publish accepted a replaced blobs binding")
	}
	if entries := readDirNames(t, disposable); len(entries) != 0 {
		t.Fatalf("publish wrote through the replaced blobs name: %v", entries)
	}
	if entries := readDirNames(t, renamed); !equalNames(entries, []string{staged}) {
		t.Fatalf("failed publish changed the vetted directory: %v", entries)
	}
	if err := blobs.Remove(staged); err != nil {
		t.Fatalf("remove staged file through the pinned directory: %v", err)
	}
	if entries := readDirNames(t, renamed); len(entries) != 0 {
		t.Fatalf("staged file left behind: %v", entries)
	}
}

// TestAttachmentPublishVerifiesExistingDigestBytes refuses to deduplicate on a
// digest name whose bytes do not match the staged content, including the
// same-length corruption the old regular-mode check could not see. The
// existing file is never replaced, and a correct file still deduplicates.
func TestAttachmentPublishVerifiesExistingDigestBytes(t *testing.T) {
	dataDir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dataDir, attachmentBlobDir), 0o700); err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	blobs, err := attachmentBlobs(root)
	if err != nil {
		t.Fatalf("vet the plain blobs directory: %v", err)
	}
	defer blobs.Close()

	body := []byte(uploadPDF + "same-length corruption probe")
	source := filepath.Join(t.TempDir(), "source")
	if err := os.WriteFile(source, body, 0o600); err != nil {
		t.Fatal(err)
	}
	digest, size, staged, _, err := stageAttachmentBlob(blobs, source, 0)
	if err != nil {
		t.Fatalf("stage source: %v", err)
	}

	writeBlob := func(name string, data []byte) {
		t.Helper()
		if err := blobs.WriteFile(name, data, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	readBlob := func(name string) []byte {
		t.Helper()
		data, err := blobs.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		return data
	}

	// Same length, different bytes: the digest name exists but does not hold
	// the staged content. Publishing must refuse and leave the file alone.
	corrupted := append([]byte(nil), body...)
	corrupted[len(corrupted)/2] ^= 0xff
	writeBlob(digest, corrupted)
	if _, _, err := publishAttachmentBlob(context.Background(), root, blobs, digest, staged, size); err == nil {
		t.Fatal("publish deduplicated on a same-length corrupted blob")
	}
	if got := readBlob(digest); !bytes.Equal(got, corrupted) {
		t.Fatalf("refused publish overwrote the existing blob: %q", got)
	}

	// A different length is refused for the same reason.
	writeBlob(digest, body[:len(body)-1])
	if _, _, err := publishAttachmentBlob(context.Background(), root, blobs, digest, staged, size); err == nil {
		t.Fatal("publish deduplicated on a truncated blob")
	}
	if got := readBlob(digest); !bytes.Equal(got, body[:len(body)-1]) {
		t.Fatalf("refused publish overwrote the truncated blob: %q", got)
	}
	if _, err := blobs.Lstat(staged); err != nil {
		t.Fatalf("refused publish consumed the staged file: %v", err)
	}

	// The exact staged bytes deduplicate without touching the existing file
	// and consume the staged copy.
	writeBlob(digest, body)
	created, _, err := publishAttachmentBlob(context.Background(), root, blobs, digest, staged, size)
	if err != nil {
		t.Fatalf("deduplicate the exact blob: %v", err)
	}
	if created {
		t.Fatal("dedup reported that it created the digest name")
	}
	if got := readBlob(digest); !bytes.Equal(got, body) {
		t.Fatalf("dedup changed the existing blob: %q", got)
	}
	if _, err := blobs.Lstat(staged); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("staged file survived dedup: %v", err)
	}
}
