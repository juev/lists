package main

import (
	json "encoding/json/v2"
	"errors"
	"io/fs"
	"strings"

	"github.com/juev/lists/web/internal/syncwire"
)

const (
	plainVaultPath  = "lists/vault.json"
	legacyVaultPath = "lists/v1/vault.json"
	movedVault      = 3
)

type plainVaultFiles interface {
	syncFiles
	Entries(dir string) ([]string, error)
	Create(name string, body []byte) error
}

type fileVaultHeader struct {
	Format uint32 `json:"format"`
	ID     string `json:"vault"`
}

func readFileVaultHeader(remote syncFiles, name string) (fileVaultHeader, error) {
	var vault fileVaultHeader
	raw, err := remote.Get(name, 4096)
	if err != nil {
		return vault, err
	}
	if json.Unmarshal(raw, &vault) != nil || vault.ID == "" {
		return fileVaultHeader{}, errors.New("unreadable vault header")
	}
	return vault, nil
}

func readPlainVault(remote syncFiles) (string, error) {
	vault, err := readFileVaultHeader(remote, plainVaultPath)
	if err != nil {
		return "", err
	}
	if vault.Format != syncwire.Format {
		return "", errors.New("sync requires a plaintext format 2 vault")
	}
	return vault.ID, nil
}

func openInitialPlainVault(remote plainVaultFiles, candidate string, allowCreate bool) (string, error) {
	id, err := readPlainVault(remote)
	if errors.Is(err, fs.ErrNotExist) && allowCreate {
		if _, legacyErr := readFileVaultHeader(remote, legacyVaultPath); !errors.Is(legacyErr, fs.ErrNotExist) {
			return "", errors.New("legacy vault must be moved before joining")
		}
		if err := requireEmptyVaultNamespace(remote, "lists"); err != nil {
			return "", err
		}
		if err := requireEmptyVaultNamespace(remote, "lists/v1"); err != nil {
			return "", err
		}
		// Read back even after a failed response: the write may have completed
		// or another initializer may have won the create.
		writeErr := createFileVaultHeader(remote, plainVaultPath, fileVaultHeader{syncwire.Format, candidate})
		id, err = readPlainVault(remote)
		if err != nil {
			return "", errors.Join(writeErr, err)
		}
	}
	if err != nil {
		return "", err
	}
	legacy, err := readFileVaultHeader(remote, legacyVaultPath)
	if errors.Is(err, fs.ErrNotExist) {
		if err := requireEmptyVaultNamespace(remote, "lists/v1"); err != nil {
			return "", err
		}
		if err := verifyPlainVault(remote, id); err != nil {
			return "", err
		}
		writeErr := createFileVaultHeader(remote, legacyVaultPath, fileVaultHeader{movedVault, id})
		legacy, err = readFileVaultHeader(remote, legacyVaultPath)
		if err != nil {
			return "", errors.Join(writeErr, err)
		}
	}
	if err != nil {
		return "", err
	}
	if legacy != (fileVaultHeader{movedVault, id}) {
		return "", errors.New("legacy vault must be moved before joining")
	}
	// Persist the directory entries as well as both files. This also covers
	// a retry that finds a header after an interrupted directory sync.
	for _, dir := range []string{"lists/v1", "lists", "."} {
		if err := remote.SyncDir(dir); err != nil {
			return "", err
		}
	}
	return id, verifyPlainVault(remote, id)
}

func createFileVaultHeader(remote plainVaultFiles, name string, header fileVaultHeader) error {
	body, err := json.Marshal(header)
	if err != nil {
		return err
	}
	return remote.Create(name, body)
}

func requireEmptyVaultNamespace(remote plainVaultFiles, root string) error {
	names, err := remote.Entries(root)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	for _, name := range names {
		switch name {
		case "v1/":
			if root == "lists" {
				continue // Checked separately before making the current header.
			}
		case "log/", "snap/", "blobs/", "push/", "backups/":
			children, err := remote.Entries(root + "/" + strings.TrimSuffix(name, "/"))
			if err != nil {
				return err
			}
			if len(children) == 0 {
				continue
			}
		}
		// Another Go folder process can be staging its immutable header.
		if !strings.HasPrefix(name, ".lists-") || !strings.HasSuffix(name, ".part") {
			return errors.New("sync namespace contains data without a matching vault header")
		}
	}
	return nil
}
