package main

import (
	"bytes"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

// R146/R148: the owner of the data directory can change implementations
// without changing the VAPID key or asking browsers to subscribe again.
func TestStandaloneWebPushRegistryHandoff(t *testing.T) {
	rust := os.Getenv("LISTS_RUST_WEB")
	if rust == "" {
		t.Skip("set LISTS_RUST_WEB to the baseline lists-web executable")
	}
	db, _, dir, _ := taskStore(t)
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	goWeb := buildStandaloneGoWeb(t)
	receiver, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	var auth [16]byte
	rand.Read(auth[:])
	keys := map[string]string{
		"p256dh": base64.RawURLEncoding.EncodeToString(receiver.PublicKey().Bytes()),
		"auth":   base64.RawURLEncoding.EncodeToString(auth[:]),
	}
	// No task is due and no delivery is requested. These addresses only
	// identify subscription records in the disposable registries.
	const original = "https://push.example.invalid/old"
	const replacement = "https://push.example.invalid/new"
	const path = "/api/notifications/"
	var savedKey string
	wantSettings := map[string]any{"leads": []any{float64(15), float64(60)}, "allDay": "07:15", "summary": nil}
	for _, step := range []struct{ name, binary string }{{"rust-before", rust}, {"go", goWeb}, {"rust-after", rust}} {
		t.Run(step.name, func(t *testing.T) {
			server := startWebProcess(t, step.binary, dir, nil)
			session := webLogin(t, t.Context(), server.base, dir)
			request := func(method, route string, data map[string]any, cookie *http.Cookie, status int) map[string]any {
				t.Helper()
				var body string
				if data != nil {
					raw, err := json.Marshal(data)
					if err != nil {
						t.Fatal(err)
					}
					body = string(raw)
				}
				got, raw := webCall(t, t.Context(), server.base, method, path+route, cookie, "", body)
				var result map[string]any
				if err := json.Unmarshal(raw, &result); err != nil || got != status {
					t.Fatalf("%s %s: HTTP %d: %s (%v); want %d", method, route, got, raw, err, status)
				}
				return result
			}
			request("GET", "key", nil, nil, 401)
			key, _ := request("GET", "key", nil, session, 200)["key"].(string)
			decoded, err := base64.RawURLEncoding.DecodeString(key)
			if err != nil || len(decoded) != 65 || decoded[0] != 4 {
				t.Fatal("notification key is not a base64url uncompressed P-256 point")
			}
			if savedKey == "" {
				savedKey = key
			} else if key != savedKey {
				t.Fatal("switching runtimes changed the notification key")
			}
			switch step.name {
			case "rust-before":
				result := request("POST", "subscribe", map[string]any{
					"endpoint": original, "keys": keys, "zone": "America/Santiago", "offset": -180,
					"settings": map[string]any{"leads": []int{60, 15, 60}, "allDay": "07:15", "summary": nil},
				}, session, 200)
				if !reflect.DeepEqual(result["settings"], wantSettings) {
					t.Fatalf("Rust did not normalize the fixture settings: %v", result)
				}
			case "go":
				const extra = "https://push.example.invalid/extra"
				file := filepath.Join(dir, "web-push.json")
				before, err := os.ReadFile(file)
				if err != nil {
					t.Fatal(err)
				}
				request("POST", "subscribe", map[string]any{
					"endpoint": replacement, "replaces": original, "keys": keys, "settings": map[string]any{"leads": []int{-1}},
				}, session, 400)
				if after, err := os.ReadFile(file); err != nil || !bytes.Equal(before, after) {
					t.Fatalf("refused replacement changed subscriptions on disk: %v", err)
				}
				result := request("POST", "subscribe", map[string]any{
					"endpoint": replacement, "replaces": original, "keys": keys, "zone": "America/Santiago", "offset": -180,
				}, session, 200)
				if !reflect.DeepEqual(result["settings"], wantSettings) {
					t.Fatalf("Go did not carry over Rust settings: %v", result)
				}
				request("POST", "subscribe", map[string]any{"endpoint": extra, "keys": keys}, session, 200)
				if result := request("POST", "unsubscribe", map[string]any{"endpoint": extra}, session, 200); result["known"] != true {
					t.Fatalf("Go did not remove the extra subscription: %v", result)
				}
				if result := request("POST", "unsubscribe", map[string]any{"endpoint": extra}, session, 200); result["known"] != false {
					t.Fatalf("unsubscribing again changed the registry: %v", result)
				}
				for _, name := range []string{"web-push-key", "web-push.json"} {
					if info, err := os.Stat(filepath.Join(dir, name)); err != nil || info.Mode().Perm() != 0600 {
						t.Fatalf("registry file %s is not private: %v, %v", name, info, err)
					}
				}
			case "rust-after":
				if result := request("POST", "unsubscribe", map[string]any{"endpoint": original}, session, 200); result["known"] != false {
					t.Fatalf("Rust still has the old subscription: %v", result)
				}
				result := request("POST", "subscribe", map[string]any{"endpoint": replacement, "keys": keys}, session, 200)
				if !reflect.DeepEqual(result["settings"], wantSettings) {
					t.Fatalf("Rust did not read the Go settings: %v", result)
				}
				if result := request("POST", "unsubscribe", map[string]any{"endpoint": replacement}, session, 200); result["known"] != true {
					t.Fatalf("Rust did not remove the Go subscription: %v", result)
				}
			}
		})
	}
}
