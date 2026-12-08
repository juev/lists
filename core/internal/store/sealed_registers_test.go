package store

import (
	"bytes"
	"io"
	"testing"

	"golang.org/x/crypto/chacha20poly1305"
)

func TestSealedRegistersAuthenticateChunksAndPath(t *testing.T) {
	key, err := chacha20poly1305.NewX(make([]byte, chacha20poly1305.KeySize))
	if err != nil {
		t.Fatal(err)
	}
	const path = "lists/log/device-0000000001.jsonl"
	for _, n := range []int{0, 1, sealChunk - 1, sealChunk, sealChunk + 1, 2 * sealChunk} {
		want := bytes.Repeat([]byte{0xab}, n)
		body, err := io.ReadAll(newSealStream(key, path, bytes.NewReader(want), false))
		if err != nil {
			t.Fatal(err)
		}
		if got, err := openRegisterObject(key, path, body); err != nil || !bytes.Equal(got, want) {
			t.Fatalf("size %d: decrypted length %d (%v)", n, len(got), err)
		}
		if got, err := openRegisterObject(key, "lists/log/other.jsonl", body); err == nil || got != nil {
			t.Fatalf("size %d: accepted a different path", n)
		}
		if got, err := openRegisterObject(key, path, body[:len(body)-1]); err == nil || got != nil {
			t.Fatalf("size %d: accepted a truncated final tag", n)
		}
	}
}
