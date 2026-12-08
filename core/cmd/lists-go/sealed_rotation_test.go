package main

import (
	"crypto/sha256"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestCLISealedPassphraseRotationPreservesCiphertext(t *testing.T) {
	for _, transport := range []string{"folder", "webdav"} {
		t.Run(transport, func(t *testing.T) {
			legacy, remote, address, id, rust := sealedFixture(t, transport)
			rFile := filepath.Join(t.TempDir(), "sealed.txt")
			if err := os.WriteFile(rFile, []byte("sealed rotation fixture"), 0600); err != nil {
				t.Fatal(err)
			}
			rust("attach", id, rFile)
			rust("sync")
			inventory := func() map[string][32]byte {
				t.Helper()
				files := map[string][32]byte{}
				if err := filepath.WalkDir(remote, func(path string, item fs.DirEntry, err error) error {
					if err != nil || item.IsDir() {
						return err
					}
					data, err := os.ReadFile(path)
					if err == nil {
						files[path] = sha256.Sum256(data)
					}
					return err
				}); err != nil {
					t.Fatal(err)
				}
				return files
			}
			dir, goCLI := listFixture(t)
			prefix := "sealed-" + transport
			goCLI(prefix+"-exchange", address)
			before := inventory()
			const nextPhrase = "new-fixture-phrase"
			t.Setenv("LISTS_SYNC_NEW_PASSPHRASE", nextPhrase)
			unbound, _ := listFixture(t)
			if err := run(t.Context(), io.Discard, []string{unbound, prefix + "-change-passphrase", address}); err == nil || !strings.Contains(err.Error(), "bound sealed vault") {
				t.Fatalf("rotation did not refuse an unbound store: %v", err)
			}
			t.Setenv("LISTS_SYNC_PASSPHRASE", "wrong-fixture-phrase")
			if err := run(t.Context(), io.Discard, []string{dir, prefix + "-change-passphrase", address}); err == nil || !strings.Contains(err.Error(), "does not open") || strings.Contains(err.Error(), "wrong-fixture-phrase") {
				t.Fatalf("rotation did not safely refuse a wrong passphrase: %v", err)
			}
			if !reflect.DeepEqual(before, inventory()) {
				t.Fatal("a rejected rotation touched remote state")
			}
			t.Setenv("LISTS_SYNC_PASSPHRASE", fixturePhrase)
			goCLI(prefix+"-change-passphrase", address)
			after := inventory()
			path := filepath.Join(remote, "lists", "vault.json")
			if before[path] == after[path] {
				t.Fatal("vault key envelope was not replaced")
			}
			delete(before, path)
			delete(after, path)
			if !reflect.DeepEqual(before, after) {
				t.Fatal("rotation modified another vault object")
			}
			if err := run(t.Context(), io.Discard, []string{dir, prefix + "-exchange", address}); err == nil || !strings.Contains(err.Error(), "passphrase") {
				t.Fatalf("old passphrase still opens the vault: %v", err)
			}
			t.Setenv("LISTS_SYNC_PASSPHRASE", nextPhrase)
			goCLI("rename", id, "Changed after rotation")
			goCLI(prefix+"-exchange", address)
			cmd := exec.CommandContext(t.Context(), os.Getenv("LISTS_RUST_READER"), legacy, "sync")
			if out, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("Rust could not open the rewrapped key: %v (%s)", err, out)
			}
			if got := rust("list"); got != "inbox\t\tChanged after rotation" {
				t.Fatalf("Rust did not read the edit after rotation: %s", got)
			}
		})
	}
}
