package store

import (
	"bufio"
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
	"io"
	"math"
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
	sealTag       = chacha20poly1305.Overhead
)

var errSealAuthentication = errors.New("sealed object failed authentication")

type sealedRegisters struct {
	registerRemote
	vault   string
	header  []byte
	key     cipher.AEAD
	blobKey []byte
}

func ExchangeSealedRegisters(ctx context.Context, db *sql.DB, remote registerRemote, passphrase string, now time.Time) (ExchangeReport, error) {
	s, err := openSealedVault(remote, passphrase)
	if err != nil {
		return ExchangeReport{}, err
	}
	return ExchangeRegisters(ctx, db, s, now)
}

func openSealedVault(remote registerRemote, passphrase string) (*sealedRegisters, error) {
	vault, dataKey, err := openSealedKey(remote, passphrase)
	if err != nil {
		return nil, err
	}
	defer clear(dataKey)
	key, err := chacha20poly1305.NewX(sealedMAC(dataKey, "lists file"))
	if err != nil {
		return nil, err
	}
	return &sealedRegisters{remote, vault.Vault, vault.header, key, sealedMAC(dataKey, "lists blob name")}, nil
}

const sealedVaultPath = "lists/vault.json"

type sealedVaultHeader struct {
	Format uint32 `json:"format"`
	Vault  string `json:"vault"`
	Salt   []byte `json:"salt"`
	Nonce  []byte `json:"nonce"`
	Key    []byte `json:"key"`
	header []byte
}

func sealWrapper(passphrase string, salt []byte) (cipher.AEAD, error) {
	kek := argon2.IDKey([]byte(passphrase), salt, 3, 64*1024, 1, chacha20poly1305.KeySize)
	defer clear(kek)
	return chacha20poly1305.NewX(kek)
}

func openSealedKey(remote registerRemote, passphrase string) (*sealedVaultHeader, []byte, error) {
	if passphrase == "" {
		return nil, nil, errors.New("the sealed vault requires a passphrase")
	}
	header, err := remote.Get(sealedVaultPath)
	if err != nil {
		return nil, nil, err
	}
	var vault sealedVaultHeader
	if len(header) > 4096 || json.Unmarshal(header, &vault) != nil || vault.Format != 4 || vault.Vault == "" ||
		len(vault.Salt) < 8 || len(vault.Nonce) != chacha20poly1305.NonceSizeX || len(vault.Key) != chacha20poly1305.KeySize+sealTag {
		return nil, nil, errors.New("expected a readable format-4 vault")
	}
	wrapper, err := sealWrapper(passphrase, vault.Salt)
	if err != nil {
		return nil, nil, err
	}
	dataKey, err := wrapper.Open(nil, vault.Nonce, vault.Key, []byte("lists vault "+vault.Vault))
	if err != nil {
		return nil, nil, errors.New("the passphrase does not open the vault")
	}
	vault.header = header
	return &vault, dataKey, nil
}

func sealedMAC(key []byte, text string) []byte {
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(text))
	return mac.Sum(nil)
}

func (s *sealedRegisters) vaultIdentity() (string, error) {
	return sealedBinding + s.vault, checkSealedHeader(s.registerRemote, s.header)
}

func checkSealedHeader(remote registerRemote, header []byte) error {
	current, err := remote.Get(sealedVaultPath)
	if err != nil {
		return err
	}
	if !bytes.Equal(current, header) {
		return errors.New("sealed vault metadata changed during the operation")
	}
	return nil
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
		body, err = io.ReadAll(newSealStream(s.key, name, bytes.NewReader(data), false))
		if err != nil {
			return err
		}
	}
	publishErr := s.registerRemote.Publish(name, body)
	// A lost acknowledgement is safe only if the stored plaintext matches.
	current, readErr := s.Get(name)
	if readErr == nil && current != nil && bytes.Equal(current, data) {
		return nil
	}
	return errors.Join(errors.New("could not verify sealed publication"), publishErr, readErr)
}

func openRegisterObject(key cipher.AEAD, path string, sealed []byte) ([]byte, error) {
	plain, err := io.ReadAll(newSealStream(key, path, bytes.NewReader(sealed), true))
	if err != nil {
		return nil, err
	}
	return plain, nil
}

type sealStream struct {
	key              cipher.AEAD
	src              *bufio.Reader
	aad              []byte
	nonce            [chacha20poly1305.NonceSizeX]byte
	block, pending   []byte
	chunk            uint32
	opening, started bool
	end              error
}

func newSealStream(key cipher.AEAD, path string, src io.Reader, opening bool) *sealStream {
	return &sealStream{key: key, src: bufio.NewReaderSize(src, sealChunk+sealTag+1), aad: []byte(path), opening: opening}
}

func (s *sealStream) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	for len(s.pending) == 0 {
		if s.end != nil {
			return 0, s.end
		}
		if err := s.next(); err != nil {
			s.end = err
			return 0, err
		}
	}
	n := copy(p, s.pending)
	s.pending = s.pending[n:]
	return n, nil
}

func (s *sealStream) next() error {
	if !s.started {
		s.started = true
		if !s.opening {
			rand.Read(s.nonce[:sealPrefix])
			s.pending = append([]byte(sealMagic), s.nonce[:sealPrefix]...)
			return nil
		}
		var header [sealHeader]byte
		if _, err := io.ReadFull(s.src, header[:]); err != nil || string(header[:len(sealMagic)]) != sealMagic {
			return errors.Join(errSealAuthentication, err)
		}
		copy(s.nonce[:sealPrefix], header[len(sealMagic):])
	}
	length := sealChunk
	if s.opening {
		length += sealTag
	}
	// One byte of lookahead distinguishes an exact-size final chunk from a continuation.
	input, err := s.src.Peek(length + 1)
	if err != nil && err != io.EOF {
		return err
	}
	last := err == io.EOF
	if s.chunk == math.MaxUint32 {
		return errors.New("sealed object has too many chunks")
	}
	binary.BigEndian.PutUint32(s.nonce[sealPrefix:], s.chunk)
	s.chunk++
	if last {
		s.nonce[len(s.nonce)-1] = 1
		s.end = io.EOF
	} else {
		input = input[:length]
	}
	if s.opening {
		s.block, err = s.key.Open(s.block[:0], s.nonce[:], input, s.aad)
		if err != nil {
			return errSealAuthentication
		}
	} else {
		s.block = s.key.Seal(s.block[:0], s.nonce[:], input, s.aad)
	}
	s.src.Discard(len(input))
	s.pending = s.block
	return nil
}
