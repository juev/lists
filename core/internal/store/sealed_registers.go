package store

import (
	"bytes"
	"context"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/binary"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"golang.org/x/crypto/argon2"
	"golang.org/x/crypto/chacha20poly1305"
)

const (
	sealedBinding = "sealed:"
	sealMagic     = "LSE1"
	sealPrefix    = 19
	sealChunk     = 64 << 10
	sealHeader    = len(sealMagic) + sealPrefix
)

type sealedRegisters struct {
	registerRemote
	vault  string
	header []byte
	key    cipher.AEAD
}

func ExchangeSealedRegisters(ctx context.Context, db *sql.DB, remote registerRemote, passphrase string, now time.Time) (ExchangeReport, error) {
	if passphrase == "" {
		return ExchangeReport{}, errors.New("the sealed vault requires a passphrase")
	}
	header, err := remote.Get("lists/vault.json")
	if err != nil {
		return ExchangeReport{}, err
	}
	var vault struct {
		Format           uint32
		Vault            string
		Salt, Nonce, Key []byte
	}
	if len(header) > 4096 || json.Unmarshal(header, &vault) != nil || vault.Format != 4 || vault.Vault == "" ||
		len(vault.Salt) < 8 || len(vault.Nonce) != chacha20poly1305.NonceSizeX || len(vault.Key) != chacha20poly1305.KeySize+chacha20poly1305.Overhead {
		return ExchangeReport{}, errors.New("expected a readable format-4 vault")
	}
	kek := argon2.IDKey([]byte(passphrase), vault.Salt, 3, 64*1024, 1, chacha20poly1305.KeySize)
	wrapper, err := chacha20poly1305.NewX(kek)
	clear(kek)
	if err != nil {
		return ExchangeReport{}, err
	}
	dataKey, err := wrapper.Open(nil, vault.Nonce, vault.Key, []byte("lists vault "+vault.Vault))
	if err != nil {
		return ExchangeReport{}, errors.New("the passphrase does not open the vault")
	}
	mac := hmac.New(sha256.New, dataKey)
	clear(dataKey)
	mac.Write([]byte("lists file"))
	key, err := chacha20poly1305.NewX(mac.Sum(nil))
	if err != nil {
		return ExchangeReport{}, err
	}
	return ExchangeRegisters(ctx, db, &sealedRegisters{remote, vault.Vault, header, key}, now)
}

func (s *sealedRegisters) vaultIdentity() (string, error) {
	current, err := s.registerRemote.Get("lists/vault.json")
	if err != nil {
		return "", err
	}
	if !bytes.Equal(current, s.header) {
		return "", errors.New("sealed vault metadata changed during exchange")
	}
	return sealedBinding + s.vault, nil
}

func sealedMarker(name string) bool {
	return strings.HasPrefix(name, "lists/log/") && strings.HasSuffix(name, ".snap")
}

func (s *sealedRegisters) Get(name string) ([]byte, error) {
	data, err := s.registerRemote.Get(name)
	if err != nil || data == nil || sealedMarker(name) {
		return data, err
	}
	return openRegisterObject(s.key, name, data)
}

func (s *sealedRegisters) Publish(name string, data []byte) error {
	old, err := s.Get(name)
	if err != nil {
		return err
	}
	if old != nil {
		if bytes.Equal(old, data) {
			return nil
		}
		return errors.New("sealed register object already exists with different content")
	}
	body := data
	if !sealedMarker(name) {
		body = sealRegisterObject(s.key, name, data)
	}
	publishErr := s.registerRemote.Publish(name, body)
	// A lost acknowledgement is safe only if the stored plaintext matches.
	current, readErr := s.Get(name)
	if readErr == nil && current != nil && bytes.Equal(current, data) {
		return nil
	}
	return errors.Join(errors.New("could not verify sealed publication"), publishErr, readErr)
}

func sealRegisterObject(key cipher.AEAD, path string, plain []byte) []byte {
	var nonce [chacha20poly1305.NonceSizeX]byte
	rand.Read(nonce[:sealPrefix])
	out := append([]byte(sealMagic), nonce[:sealPrefix]...)
	aad := []byte(path)
	for chunk := uint32(0); ; chunk++ {
		binary.BigEndian.PutUint32(nonce[sealPrefix:], chunk)
		if len(plain) <= sealChunk {
			nonce[len(nonce)-1] = 1
			return key.Seal(out, nonce[:], plain, aad)
		}
		out = key.Seal(out, nonce[:], plain[:sealChunk], aad)
		plain = plain[sealChunk:]
	}
}

func openRegisterObject(key cipher.AEAD, path string, sealed []byte) ([]byte, error) {
	bad := errors.New("sealed register object failed authentication")
	if len(sealed) < sealHeader+key.Overhead() || string(sealed[:len(sealMagic)]) != sealMagic {
		return nil, bad
	}
	var nonce [chacha20poly1305.NonceSizeX]byte
	copy(nonce[:sealPrefix], sealed[len(sealMagic):sealHeader])
	sealed = sealed[sealHeader:]
	out := make([]byte, 0, len(sealed)-key.Overhead())
	aad := []byte(path)
	for chunk := uint32(0); ; chunk++ {
		binary.BigEndian.PutUint32(nonce[sealPrefix:], chunk)
		length := min(len(sealed), sealChunk+key.Overhead())
		last := len(sealed) == length
		if last {
			nonce[len(nonce)-1] = 1
		}
		var err error
		out, err = key.Open(out, nonce[:], sealed[:length], aad)
		if err != nil {
			return nil, bad
		}
		if last {
			return out, nil
		}
		sealed = sealed[length:]
	}
}
