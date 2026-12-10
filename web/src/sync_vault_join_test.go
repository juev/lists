package main

import (
	"errors"
	"io/fs"
	"os"
	"testing"
)

func TestInitialVaultRefusesManagedDataWithoutHeader(t *testing.T) {
	for _, file := range []string{
		"lists/log/aaaaaaaaaaaa-0000000001.snap",
		"lists/blobs/ab/digest",
		"lists/backups/aaaaaaaaaaaa/backup",
		"lists/v1/vault.json",
		"lists/v1/snap/aaaaaaaaaaaa-0000000001.jsonl",
		"lists/vault.json",
	} {
		t.Run(file, func(t *testing.T) {
			folder := folderSyncFiles{openFolderTestRoot(t, t.TempDir())}
			const untouched = "existing data"
			if err := folder.Create(file, []byte(untouched)); err != nil {
				t.Fatal(err)
			}
			if _, err := openInitialPlainVault(folder, "candidate", true); err == nil {
				t.Fatal("initialized over existing data")
			}
			if body, err := folder.Get(file, 4096); err != nil || string(body) != untouched {
				t.Fatalf("changed existing data: %q, %v", body, err)
			}
			if file != plainVaultPath {
				if _, err := folder.Get(plainVaultPath, 4096); !errors.Is(err, fs.ErrNotExist) {
					t.Fatalf("created a header despite unknown data: %v", err)
				}
			}
			if file != legacyVaultPath {
				if _, err := folder.Get(legacyVaultPath, 4096); !errors.Is(err, fs.ErrNotExist) {
					t.Fatalf("created a marker despite unknown data: %v", err)
				}
			}
		})
	}
}

type failVaultMarker struct{ plainVaultFiles }

func (s failVaultMarker) Create(name string, body []byte) error {
	if name == legacyVaultPath {
		return errors.New("marker publication interrupted")
	}
	return s.plainVaultFiles.Create(name, body)
}

func TestFirstFileSyncRetriesMarkerBeforeBinding(t *testing.T) {
	ctx := t.Context()
	db := testWebSyncDB(t)
	dir := t.TempDir()
	cfg := testWebSyncConfig(t, map[string]string{"LISTS_SYNC": "folder", "LISTS_SYNC_PATH": dir})
	if err := cfg.prepare(ctx, db); err != nil {
		t.Fatal(err)
	}
	intent := syncMergeText(t, db, `SELECT value FROM meta WHERE key='go_file_join'`)
	folder := folderSyncFiles{openFolderTestRoot(t, dir)}
	match := folderBindingMatch(folder.Root)
	if _, err := openPlainSyncBinding(ctx, db, folder, "folder", match, false, false); err == nil {
		t.Fatal("an attachment pass opened a vault before the first field pass")
	}
	if _, err := openPlainSyncBinding(ctx, db, folder, "folder", match, true, false); err == nil {
		t.Fatal("created a plaintext vault with creation disabled")
	}
	if _, err := folder.Get(plainVaultPath, 4096); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("unexpected vault header: %v", err)
	}
	if _, err := openPlainSyncBinding(ctx, db, failVaultMarker{folder}, "folder", match, true, true); err == nil {
		t.Fatal("a field pass bound the vault before writing the marker")
	}
	if id, err := readPlainVault(folder); err != nil || id != intent {
		t.Fatalf("current header: %q, %v", id, err)
	}
	if got := syncMergeText(t, db, `SELECT count(*) FROM meta WHERE key='go_folder_vault'`); got != "0" {
		t.Fatal("partial initialization recorded a binding")
	}

	if err := cfg.prepare(ctx, db); err != nil {
		t.Fatal(err)
	}
	if id, err := openPlainSyncBinding(ctx, db, folder, "folder", match, true, true); err != nil || id != intent {
		t.Fatalf("resume the interrupted join: %q, %v", id, err)
	}
	if header, err := readFileVaultHeader(folder, legacyVaultPath); err != nil || header != (fileVaultHeader{movedVault, intent}) {
		t.Fatalf("legacy marker: %+v, %v", header, err)
	}
	if got := syncMergeText(t, db, `SELECT count(*) FROM meta WHERE key='go_file_join'`); got != "0" {
		t.Fatal("completed binding kept the initialization intent")
	}
	if err := folder.Remove(plainVaultPath); err != nil {
		t.Fatal(err)
	}
	if _, err := openPlainSyncBinding(ctx, db, folder, "folder", match, true, true); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("bound server tried to initialize a replacement vault: %v", err)
	}
}

func TestInitialVaultDoesNotAdoptOwnRemoteHistory(t *testing.T) {
	ctx := t.Context()
	db := testWebSyncDB(t)
	dir := t.TempDir()
	folder := folderSyncFiles{openFolderTestRoot(t, dir)}
	if err := testWebSyncConfig(t, map[string]string{"LISTS_SYNC": "folder", "LISTS_SYNC_PATH": dir}).prepare(ctx, db); err != nil {
		t.Fatal(err)
	}
	if _, err := openInitialPlainVault(folder, "existing", true); err != nil {
		t.Fatal(err)
	}
	device := syncMergeText(t, db, `SELECT value FROM meta WHERE key='device'`)
	if err := folder.Create("lists/log/"+device+"-0000000001.snap", nil); err != nil {
		t.Fatal(err)
	}
	if _, err := openPlainSyncBinding(ctx, db, folder, "folder", folderBindingMatch(folder.Root), true, true); err == nil {
		t.Fatal("a new device accepted a vault that already had its own marker")
	}
	if got := syncMergeText(t, db, `SELECT count(*) FROM meta WHERE key='go_folder_vault'`); got != "0" {
		t.Fatal("conflicting history was bound")
	}
}
