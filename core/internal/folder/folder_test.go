package folder

import (
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestFolderStorage(t *testing.T) {
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	store := Store{Root: root}
	if names, err := store.List("lists/log"); err != nil || len(names) != 0 {
		t.Fatalf("missing folder: %v, %v", names, err)
	}
	if data, err := store.Get("lists/log/missing"); err != nil || data != nil {
		t.Fatalf("missing object: %q, %v", data, err)
	}
	const path = "lists/log/device-0000000001.jsonl"
	for _, want := range []string{"first\n", "replacement\n"} {
		if err := store.Put(path, []byte(want)); err != nil {
			t.Fatal(err)
		}
		if data, err := store.Get(path); err != nil || string(data) != want {
			t.Fatalf("read %q, %v", data, err)
		}
	}
	if names, err := store.List("lists/log"); err != nil || !slices.Equal(names, []string{filepath.Base(path)}) {
		t.Fatalf("listed %v, %v", names, err)
	}
	for _, invalid := range []string{"../external", "/absolute", ".", "lists//log"} {
		if err := store.Put(invalid, []byte("invalid")); err == nil {
			t.Fatalf("accepted %q", invalid)
		}
	}
	outside := t.TempDir()
	if err := root.Symlink(outside, "escape"); err != nil {
		t.Fatal(err)
	}
	if err := store.Put("escape/file", []byte("outside")); err == nil {
		t.Fatal("followed symlink outside root")
	}
	if _, err := os.Stat(filepath.Join(outside, "file")); !os.IsNotExist(err) {
		t.Fatalf("outside file: %v", err)
	}
}

func TestPublishRetriesButNeverReplacesAnImmutableLog(t *testing.T) {
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	s := Store{Root: root}
	const name = "lists/log/device-0000000001.jsonl"
	for range 2 {
		if err := s.Publish(name, []byte("unchanged\n")); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.Publish(name, []byte("conflicting\n")); err == nil {
		t.Fatal("replaced the frozen payload")
	}
	if data, err := s.Get(name); err != nil || string(data) != "unchanged\n" {
		t.Fatalf("got %q, %v", data, err)
	}
}
