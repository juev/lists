package main

import (
	"bytes"
	"encoding/json/jsontext"
	json "encoding/json/v2"
	"errors"
	"io/fs"
	"strings"

	"github.com/juev/lists/web/internal/syncwire"
)

const (
	plainVaultPath    = "lists/vault.json"
	legacyVaultPath   = "lists/v1/vault.json"
	plainVaultFormat1 = 1
	movedVault        = 3
	vaultHeaderLimit  = 4096
)

type plainVaultFiles interface {
	syncFiles
	Entries(dir string) ([]string, error)
	Create(name string, body []byte) error
	ReplaceByte(name string, limit int64, value byte, locate func([]byte) (int64, error)) error
}

type fileVaultHeader struct {
	Format uint32 `json:"format"`
	ID     string `json:"vault"`
}

func readFileVaultHeader(remote syncFiles, name string) (fileVaultHeader, error) {
	raw, err := remote.Get(name, vaultHeaderLimit)
	if err != nil {
		return fileVaultHeader{}, err
	}
	return decodeFileVaultHeader(raw)
}

func decodeFileVaultHeader(raw []byte) (fileVaultHeader, error) {
	var vault fileVaultHeader
	if json.Unmarshal(raw, &vault) != nil || vault.ID == "" {
		return fileVaultHeader{}, errors.New("unreadable vault header")
	}
	return vault, nil
}

func readPlainVault(remote syncFiles) (string, error) {
	vault, err := readPlainVaultHeader(remote, false)
	return vault.ID, err
}

func readPlainVaultHeader(remote syncFiles, allowUpgrade bool) (fileVaultHeader, error) {
	vault, err := readFileVaultHeader(remote, plainVaultPath)
	if err != nil {
		return fileVaultHeader{}, err
	}
	if vault.Format != syncwire.Format && !(allowUpgrade && vault.Format == plainVaultFormat1) {
		return fileVaultHeader{}, errors.New("sync requires a plaintext format 2 vault")
	}
	return vault, nil
}

func checkFormat1Layout(remote plainVaultFiles, id string) error {
	marker, err := readFileVaultHeader(remote, legacyVaultPath)
	if errors.Is(err, fs.ErrNotExist) {
		return requireEmptyVaultNamespace(remote, "lists/v1")
	}
	if err != nil {
		return err
	}
	if marker != (fileVaultHeader{movedVault, id}) {
		return errors.New("legacy vault must be moved before upgrading")
	}
	return refuseUnmovedLogs(remote)
}

// S46: only the current header changes. Both formats of logs and snapshots
// remain readable, and concurrent upgrades publish the same format 2 header.
func upgradePlainVault(remote plainVaultFiles, id string) error {
	writeErr := remote.ReplaceByte(plainVaultPath, vaultHeaderLimit, '2', func(raw []byte) (int64, error) {
		return format1VersionOffset(raw, id)
	})
	// Another device may already have upgraded, or the write response was lost.
	if err := verifyPlainVault(remote, id); err != nil {
		return errors.Join(writeErr, err)
	}
	return remote.SyncDir("lists")
}

func format1VersionOffset(raw []byte, id string) (int64, error) {
	current, err := decodeFileVaultHeader(raw)
	if err != nil {
		return 0, err
	}
	if current != (fileVaultHeader{plainVaultFormat1, id}) {
		return 0, errors.New("vault changed before format upgrade")
	}
	d := jsontext.NewDecoder(bytes.NewReader(raw))
	// The entire object was validated above; only top-level members matter.
	if _, err := d.ReadToken(); err != nil {
		return 0, err
	}
	for d.PeekKind() == '"' {
		key, err := d.ReadToken()
		if err != nil {
			return 0, err
		}
		isFormat := key.String() == "format"
		value, err := d.ReadValue()
		if err != nil {
			return 0, err
		}
		if isFormat && bytes.Equal(value, []byte("1")) {
			return d.InputOffset() - 1, nil
		}
	}
	return 0, errors.New("vault format is not a single version byte")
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
