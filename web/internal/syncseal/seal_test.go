package syncseal

import (
	"bytes"
	"errors"
	"io"
	"strconv"
	"testing"

	"golang.org/x/crypto/chacha20poly1305"
)

func TestSealStreamChunkBoundaries(t *testing.T) {
	cipher, err := chacha20poly1305.NewX(bytes.Repeat([]byte{7}, chacha20poly1305.KeySize))
	if err != nil {
		t.Fatal(err)
	}
	keys := &Keys{file: cipher}
	for _, size := range []int{0, 1, chunkSize - 1, chunkSize, chunkSize + 1, 2 * chunkSize} {
		t.Run(strconv.Itoa(size), func(t *testing.T) {
			plain := bytes.Repeat([]byte{7}, size)
			sealed, err := io.ReadAll(keys.Encrypt("original", bytes.NewReader(plain)))
			expectedSize, sizeErr := CipherSize(int64(size))
			if err != nil || sizeErr != nil || int64(len(sealed)) != expectedSize {
				t.Fatalf("wrong ciphertext size: %d, want %d; %v, %v", len(sealed), expectedSize, err, sizeErr)
			}
			opened, err := io.ReadAll(keys.Decrypt("original", bytes.NewReader(sealed)))
			if err != nil || !bytes.Equal(opened, plain) {
				t.Fatalf("chunk round trip: %v", err)
			}
			if _, err := io.ReadAll(keys.Decrypt("wrong path", bytes.NewReader(sealed))); !errors.Is(err, errAuthentication) {
				t.Fatalf("same cryptogram opened under a wrong path: %v", err)
			}
			if _, err := io.ReadAll(keys.Decrypt("original", bytes.NewReader(sealed[:len(sealed)-1]))); !errors.Is(err, errAuthentication) {
				t.Fatalf("accepted a truncated last chunk: %v", err)
			}
		})
	}
}
