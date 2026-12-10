// Package syncseal implements the Lists format-4 vault key and file format.
package syncseal

import (
	"bufio"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	json "encoding/json/v2"
	"errors"
	"io"
	"math"

	"golang.org/x/crypto/argon2"
	"golang.org/x/crypto/chacha20poly1305"
)

const (
	Format     = 4
	magic      = "LSE1"
	prefixSize = 19
	headerSize = len(magic) + prefixSize
	chunkSize  = 64 << 10
	tagSize    = chacha20poly1305.Overhead
)

var errAuthentication = errors.New("sealed file failed authentication")

type Keys struct {
	file cipher.AEAD
	name []byte
}

// OpenVault authenticates the wrapped key against the vault identifier (S54).
func OpenVault(header []byte, passphrase string) (string, *Keys, error) {
	if passphrase == "" {
		return "", nil, errors.New("the encrypted storage requires its passphrase")
	}
	var vault struct {
		Format uint32 `json:"format"`
		ID     string `json:"vault"`
		Salt   []byte `json:"salt"`
		Nonce  []byte `json:"nonce"`
		Key    []byte `json:"key"`
	}
	if len(header) > 4096 || json.Unmarshal(header, &vault) != nil || vault.Format != Format || vault.ID == "" ||
		len(vault.Salt) < 8 || len(vault.Nonce) != chacha20poly1305.NonceSizeX || len(vault.Key) != chacha20poly1305.KeySize+tagSize {
		return "", nil, errors.New("unreadable encrypted vault")
	}
	kek := argon2.IDKey([]byte(passphrase), vault.Salt, 3, 64<<10, 1, chacha20poly1305.KeySize)
	defer clear(kek)
	wrapper, err := chacha20poly1305.NewX(kek)
	if err != nil {
		return "", nil, err
	}
	dataKey, err := wrapper.Open(nil, vault.Nonce, vault.Key, []byte("lists vault "+vault.ID))
	if err != nil {
		return "", nil, errors.New("the passphrase does not open the vault")
	}
	defer clear(dataKey)
	fileKey := mac(dataKey, "lists file")
	defer clear(fileKey)
	file, err := chacha20poly1305.NewX(fileKey)
	if err != nil {
		return "", nil, err
	}
	return vault.ID, &Keys{file: file, name: mac(dataKey, "lists blob name")}, nil
}

func mac(key []byte, text string) []byte {
	h := hmac.New(sha256.New, key)
	h.Write([]byte(text))
	return h.Sum(nil)
}

func (k *Keys) BlobName(digest string) string {
	return hex.EncodeToString(mac(k.name, digest))
}

// CipherSize includes the header and the tag on each chunk, including an empty file.
func CipherSize(plain int64) (int64, error) {
	if plain < 0 || plain > int64(math.MaxUint32)*chunkSize {
		return 0, errors.New("sealed file has too many chunks")
	}
	chunks := max(1, (plain+chunkSize-1)/chunkSize)
	return int64(headerSize) + plain + chunks*tagSize, nil
}

func (k *Keys) Encrypt(name string, plain io.Reader) io.Reader {
	return k.stream(name, plain, false)
}

// Decrypt yields authenticated chunks. The caller must read to EOF before
// publishing any decoded data: a missing final chunk is an error (S57).
func (k *Keys) Decrypt(name string, sealed io.Reader) io.Reader {
	return k.stream(name, sealed, true)
}

func (k *Keys) stream(name string, source io.Reader, opening bool) io.Reader {
	return &stream{key: k.file, aad: []byte(name), source: bufio.NewReaderSize(source, chunkSize+tagSize+1), opening: opening}
}

type stream struct {
	key              cipher.AEAD
	aad              []byte
	source           *bufio.Reader
	nonce            [chacha20poly1305.NonceSizeX]byte
	chunk            uint32
	block, pending   []byte
	opening, started bool
	end              error
}

func (s *stream) Read(p []byte) (int, error) {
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

func (s *stream) next() error {
	if !s.started {
		s.started = true
		if !s.opening {
			rand.Read(s.nonce[:prefixSize])
			s.pending = append([]byte(magic), s.nonce[:prefixSize]...)
			return nil
		}
		var header [headerSize]byte
		if _, err := io.ReadFull(s.source, header[:]); err != nil || string(header[:len(magic)]) != magic {
			return errors.Join(errAuthentication, err)
		}
		copy(s.nonce[:prefixSize], header[len(magic):])
	}
	length := chunkSize
	if s.opening {
		length += tagSize
	}
	// One byte of lookahead distinguishes a full last chunk from a continuation.
	input, err := s.source.Peek(length + 1)
	if err != nil && err != io.EOF {
		return err
	}
	if s.chunk == math.MaxUint32 {
		return errors.New("sealed file has too many chunks")
	}
	binary.BigEndian.PutUint32(s.nonce[prefixSize:], s.chunk)
	s.chunk++
	last := err == io.EOF
	if last {
		s.nonce[len(s.nonce)-1] = 1
	} else {
		input = input[:length]
	}
	if s.opening {
		s.block, err = s.key.Open(s.block[:0], s.nonce[:], input, s.aad)
		if err != nil {
			return errAuthentication
		}
	} else {
		s.block = s.key.Seal(s.block[:0], s.nonce[:], input, s.aad)
	}
	s.source.Discard(len(input))
	s.pending = s.block
	if last {
		s.end = io.EOF
	}
	return nil
}
