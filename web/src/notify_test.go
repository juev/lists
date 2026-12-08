package main

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
)

func TestPushDeliversSignedEncryptedTestAndRemovesGone(t *testing.T) {
	key, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	var auth [16]byte
	rand.Read(auth[:])
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	store, err := openPush(root)
	if err != nil {
		t.Fatal(err)
	}
	var deliveries atomic.Int32
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.Header.Get("Content-Encoding") != "aes128gcm" || r.Header.Get("TTL") != "3600" || len(r.Header.Get("Topic")) != 32 {
			t.Error("unexpected push request headers")
		}
		body, err := io.ReadAll(io.LimitReader(r.Body, 4097))
		if err != nil || len(body) > 4096 {
			t.Error("invalid encrypted push size")
		}
		if !pushTestPayload(key, auth[:], body) {
			t.Error("push body did not decrypt to the test payload")
		}
		jwt, public, ok := strings.Cut(strings.TrimPrefix(r.Header.Get("Authorization"), "vapid t="), ", k=")
		head, claimsAndSig, valid := strings.Cut(jwt, ".")
		claims, sig, valid2 := strings.Cut(claimsAndSig, ".")
		decoded, err := base64.RawURLEncoding.DecodeString(sig)
		x, y := elliptic.Unmarshal(elliptic.P256(), store.key.PublicKey().Bytes())
		digest := sha256.Sum256([]byte(head + "." + claims))
		if !ok || !valid || !valid2 || err != nil || len(decoded) != 64 || public != base64.RawURLEncoding.EncodeToString(store.key.PublicKey().Bytes()) ||
			!ecdsa.Verify(&ecdsa.PublicKey{Curve: elliptic.P256(), X: x, Y: y}, digest[:], new(big.Int).SetBytes(decoded[:32]), new(big.Int).SetBytes(decoded[32:])) {
			t.Error("VAPID signature or public key did not verify")
		}
		if deliveries.Add(1) == 1 {
			w.WriteHeader(http.StatusCreated)
		} else {
			w.WriteHeader(http.StatusGone)
		}
	}))
	defer upstream.Close()
	store.browsers = []pushBrowser{{Endpoint: upstream.URL, P256DH: base64.RawURLEncoding.EncodeToString(key.PublicKey().Bytes()), Auth: base64.RawURLEncoding.EncodeToString(auth[:])}}
	if _, err := store.deliver(t.Context(), store.browsers[0], "test", []byte(`{"key":"test","kind":"test"}`)); err == nil || !strings.Contains(err.Error(), "no usable public push address") || deliveries.Load() != 0 {
		t.Fatal("production push transport did not refuse a local address before connecting")
	}
	store.client = upstream.Client()
	for _, want := range []int{200, 410, 404} {
		body, _ := json.Marshal(map[string]string{"endpoint": upstream.URL})
		r := httptest.NewRequest(http.MethodPost, "/api/notifications/test", bytes.NewReader(body))
		r.Header.Set("X-Lists", "1")
		w := httptest.NewRecorder()
		store.manage(w, r)
		if w.Code != want || (want == 200 && deliveries.Load() != 1) {
			t.Fatalf("test delivery: status %d, sent %d, want status %d", w.Code, deliveries.Load(), want)
		}
	}
	again, err := openPush(root)
	if err != nil || len(again.browsers) != 0 || deliveries.Load() != 2 {
		t.Fatalf("gone subscription was not removed persistently: %v", err)
	}
}

func pushTestPayload(receiver *ecdh.PrivateKey, auth, body []byte) bool {
	if len(body) < 86 || body[20] != 65 {
		return false
	}
	point, err := ecdh.P256().NewPublicKey(body[21:86])
	if err != nil {
		return false
	}
	shared, err := receiver.ECDH(point)
	if err != nil {
		return false
	}
	info := "WebPush: info\x00" + string(receiver.PublicKey().Bytes()) + string(point.Bytes())
	ikm, _ := hkdf.Key(sha256.New, shared, auth, info, 32)
	key, _ := hkdf.Key(sha256.New, ikm, body[:16], "Content-Encoding: aes128gcm\x00", 16)
	nonce, _ := hkdf.Key(sha256.New, ikm, body[:16], "Content-Encoding: nonce\x00", 12)
	block, _ := aes.NewCipher(key)
	gcm, _ := cipher.NewGCM(block)
	plain, err := gcm.Open(nil, nonce, body[86:], nil)
	plain = bytes.TrimRight(plain, "\x00")
	var payload map[string]string
	return err == nil && len(plain) > 0 && plain[len(plain)-1] == 2 && json.Unmarshal(plain[:len(plain)-1], &payload) == nil && payload["kind"] == "test" && payload["key"] == "test"
}
