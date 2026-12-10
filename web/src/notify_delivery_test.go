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

	"github.com/juev/lists/web/internal/store"
)

func TestWebPushTestRouteSignsEncryptsAndRetiresGoneSubscription(t *testing.T) {
	const subject = "mailto:lists@example.test"
	t.Setenv("LISTS_VAPID_SUBJECT", subject)
	key, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	var auth [16]byte
	rand.Read(auth[:])
	dir := t.TempDir()
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	push, err := openPushRegistry(root)
	if err != nil {
		t.Fatal(err)
	}
	var deliveries atomic.Int32
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.Header.Get("Content-Encoding") != "aes128gcm" ||
			r.Header.Get("TTL") != "3600" || len(r.Header.Get("Topic")) != 32 {
			t.Error("unexpected push request headers")
		}
		body, err := io.ReadAll(io.LimitReader(r.Body, 4097))
		if err != nil || len(body) > 4096 || !pushTestPayload(key, auth[:], body) {
			t.Error("push body did not decrypt to the test payload")
		}
		jwt, public, ok := strings.Cut(strings.TrimPrefix(r.Header.Get("Authorization"), "vapid t="), ", k=")
		head, remainder, valid := strings.Cut(jwt, ".")
		claims, sig, valid2 := strings.Cut(remainder, ".")
		decoded, err := base64.RawURLEncoding.DecodeString(sig)
		x, y := elliptic.Unmarshal(elliptic.P256(), push.key.PublicKey().Bytes())
		digest := sha256.Sum256([]byte(head + "." + claims))
		if !ok || !valid || !valid2 || err != nil || len(decoded) != 64 || public != push.publicKey() ||
			!ecdsa.Verify(&ecdsa.PublicKey{Curve: elliptic.P256(), X: x, Y: y}, digest[:], new(big.Int).SetBytes(decoded[:32]), new(big.Int).SetBytes(decoded[32:])) {
			t.Error("VAPID signature or public key did not verify")
		}
		claimBytes, err := base64.RawURLEncoding.DecodeString(claims)
		var claim struct{ Aud, Sub string }
		if err != nil || json.Unmarshal(claimBytes, &claim) != nil || claim.Aud != "https://"+r.Host || claim.Sub != subject {
			t.Error("VAPID audience or contact does not match the request")
		}
		if deliveries.Add(1) == 1 {
			w.WriteHeader(http.StatusCreated)
		} else {
			w.WriteHeader(http.StatusGone)
		}
	}))
	defer upstream.Close()
	tokens, err := openAPITokens(dir)
	if err != nil {
		t.Fatal(err)
	}
	routes := webRoutesWithTokens("test", nil, dir, webAuthConfig{password: "fixture-only"}, store.Limits{}, tokens, nil, push, nil)
	session := tokenLogin(t, routes)
	request := func(route string, data map[string]any, cookie *http.Cookie, marker bool, status int) {
		t.Helper()
		body, err := json.Marshal(data)
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(http.MethodPost, "/api/notifications/"+route, bytes.NewReader(body))
		if cookie != nil {
			req.AddCookie(cookie)
		}
		if marker {
			req.Header.Set("X-Lists", "1")
		}
		resp := httptest.NewRecorder()
		routes.ServeHTTP(resp, req)
		if resp.Code != status {
			t.Fatalf("%s: HTTP %d: %s; want %d", route, resp.Code, resp.Body, status)
		}
	}
	request("subscribe", map[string]any{
		"endpoint": upstream.URL, "keys": map[string]string{
			"p256dh": base64.RawURLEncoding.EncodeToString(key.PublicKey().Bytes()),
			"auth":   base64.RawURLEncoding.EncodeToString(auth[:]),
		},
	}, session, true, 200)
	endpoint := map[string]any{"endpoint": upstream.URL}
	request("test", endpoint, nil, true, 401)
	request("test", endpoint, session, false, 400)
	request("test", endpoint, session, true, 502)
	if deliveries.Load() != 0 {
		t.Fatal("the production transport attempted a request to loopback")
	}
	push.client = upstream.Client()
	request("test", endpoint, session, true, 200)
	request("test", endpoint, session, true, 410)
	request("test", endpoint, session, true, 404)
	again, err := openPushRegistry(root)
	if err != nil || len(again.browsers) != 0 || deliveries.Load() != 2 {
		t.Fatalf("gone subscription was not removed persistently: %v", err)
	}
}

func pushTestPayload(receiver *ecdh.PrivateKey, auth, body []byte) bool {
	var payload map[string]string
	return json.Unmarshal(decryptPushTestPayload(receiver, auth, body), &payload) == nil &&
		payload["kind"] == "test" && payload["key"] == "test"
}

func decryptPushTestPayload(receiver *ecdh.PrivateKey, auth, body []byte) []byte {
	if len(body) < 86 || body[20] != 65 {
		return nil
	}
	point, err := ecdh.P256().NewPublicKey(body[21:86])
	if err != nil {
		return nil
	}
	shared, err := receiver.ECDH(point)
	if err != nil {
		return nil
	}
	info := "WebPush: info\x00" + string(receiver.PublicKey().Bytes()) + string(point.Bytes())
	ikm, _ := hkdf.Key(sha256.New, shared, auth, info, 32)
	key, _ := hkdf.Key(sha256.New, ikm, body[:16], "Content-Encoding: aes128gcm\x00", 16)
	nonce, _ := hkdf.Key(sha256.New, ikm, body[:16], "Content-Encoding: nonce\x00", 12)
	block, _ := aes.NewCipher(key)
	gcm, _ := cipher.NewGCM(block)
	plain, err := gcm.Open(nil, nonce, body[86:], nil)
	plain = bytes.TrimRight(plain, "\x00")
	if err != nil || len(plain) == 0 || plain[len(plain)-1] != 2 {
		return nil
	}
	return plain[:len(plain)-1]
}
