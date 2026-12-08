package store

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"

	"golang.org/x/crypto/chacha20poly1305"
)

func ChangeSealedPassphrase(ctx context.Context, db *sql.DB, remote interface {
	registerRemote
	Put(string, []byte) error
}, oldPhrase, newPhrase string) error {
	if newPhrase == "" || oldPhrase == newPhrase {
		return errors.New("the new passphrase must be nonempty and different")
	}
	vault, key, err := openSealedKey(remote, oldPhrase)
	if err != nil {
		return err
	}
	defer clear(key)
	vault.Salt = make([]byte, 16)
	vault.Nonce = make([]byte, chacha20poly1305.NonceSizeX)
	rand.Read(vault.Salt)
	rand.Read(vault.Nonce)
	wrapper, err := sealWrapper(newPhrase, vault.Salt)
	if err != nil {
		return err
	}
	vault.Key = wrapper.Seal(nil, vault.Nonce, key, []byte("lists vault "+vault.Vault))
	data, err := json.Marshal(vault)
	if err != nil {
		return err
	}
	return writeTransaction(ctx, db, func(tx *sql.Tx) error {
		var bound string
		if err := tx.QueryRowContext(ctx, `UPDATE meta SET value=value WHERE key='go_folder_vault' RETURNING value`).Scan(&bound); err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if bound != sealedBinding+vault.Vault {
			return errors.New("passphrase change requires the bound sealed vault")
		}
		// shortcut: this is not a cross-device compare-and-swap; serialize concurrent rotations before supporting them.
		if err := checkSealedHeader(remote, vault.header); err != nil {
			return err
		}
		putErr := remote.Put(sealedVaultPath, data)
		if err := checkSealedHeader(remote, data); err != nil {
			return errors.Join(errors.New("could not verify vault passphrase change"), putErr, err)
		}
		return nil
	})
}
