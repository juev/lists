package main

import (
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestOIDCPreviewSignsInWithVerifiedClaims(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	const clientID = "lists-fixture"
	const publicURL = "https://localhost:8080"
	const callback = publicURL + "/auth/callback"
	var requests sync.Map
	type grant struct{ challenge, nonce, mode string }
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		issuer := "http://" + r.Host
		switch r.URL.Path {
		case "/.well-known/openid-configuration":
			jsonReply(w, 200, map[string]any{"issuer": issuer, "authorization_endpoint": issuer + "/authorize", "token_endpoint": issuer + "/token", "jwks_uri": issuer + "/keys", "id_token_signing_alg_values_supported": []string{"RS256"}})
		case "/keys":
			jsonReply(w, 200, map[string]any{"keys": []map[string]string{{"kty": "RSA", "kid": "fixture", "use": "sig", "alg": "RS256", "n": base64.RawURLEncoding.EncodeToString(key.N.Bytes()), "e": "AQAB"}}})
		case "/token":
			_ = r.ParseForm()
			value, exists := requests.LoadAndDelete(r.Form.Get("code"))
			proof := sha256.Sum256([]byte(r.Form.Get("code_verifier")))
			if !exists || r.Form.Get("client_id") != clientID || r.Form.Get("redirect_uri") != callback ||
				r.Form.Get("grant_type") != "authorization_code" || value.(grant).challenge != base64.RawURLEncoding.EncodeToString(proof[:]) {
				authError(w, 400, "unexpected code exchange")
				return
			}
			g := value.(grant)
			claims := map[string]any{"iss": issuer, "aud": clientID, "sub": "fixture-user", "nonce": g.nonce,
				"exp": time.Now().Add(time.Minute).Unix(), "iat": time.Now().Unix(), "email": "allowed@example.org", "email_verified": true}
			switch g.mode {
			case "nonce":
				claims["nonce"] = "wrong"
			case "audience":
				claims["aud"] = "other-client"
			case "issuer":
				claims["iss"] = "https://other.example.org"
			case "expired":
				claims["exp"] = time.Now().Add(-time.Minute).Unix()
			case "unverified":
				claims["email_verified"] = false
			case "not-allowed":
				claims["email"] = "another@example.org"
			}
			header := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"RS256","kid":"fixture"}`))
			body, _ := json.Marshal(claims)
			unsigned := header + "." + base64.RawURLEncoding.EncodeToString(body)
			digest := sha256.Sum256([]byte(unsigned))
			sig, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, digest[:])
			if err != nil {
				t.Error(err)
				return
			}
			if g.mode == "signature" {
				sig[0] ^= 1
			}
			jsonReply(w, 200, map[string]string{"access_token": "fixture-access", "token_type": "Bearer", "id_token": unsigned + "." + base64.RawURLEncoding.EncodeToString(sig)})
		default:
			http.NotFound(w, r)
		}
	}))
	defer provider.Close()
	t.Setenv("LISTS_OIDC_ISSUER", provider.URL)
	t.Setenv("LISTS_OIDC_CLIENT_ID", clientID)
	t.Setenv("LISTS_OIDC_CLIENT_SECRET", "")
	t.Setenv("LISTS_OIDC_ALLOW", "Allowed@example.org")
	t.Setenv("LISTS_WEB_URL", publicURL)
	t.Setenv("LISTS_WEB_PASSWORD", "")
	auth, err := previewAuthFromEnv()
	if err != nil {
		t.Fatalf("configured OIDC is unavailable: %v", err)
	}
	app := publicRoutes(nil, nil, auth, false)
	request := func(method, target string, cookie *http.Cookie) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, publicURL+target, strings.NewReader("{}"))
		if cookie != nil {
			r.AddCookie(cookie)
		}
		w := httptest.NewRecorder()
		app.ServeHTTP(w, r)
		return w
	}
	if w := request("GET", "/auth/methods", nil); w.Code != 200 || !strings.Contains(w.Body.String(), `"oidc":true`) {
		t.Fatalf("OIDC unavailable in auth methods: %d", w.Code)
	}
	if code := request("POST", "/api/login", nil).Code; code != 401 {
		t.Fatalf("password login in OIDC-only mode: %d", code)
	}
	if code := request("GET", "/api/overview", nil).Code; code != 401 {
		t.Fatalf("unauthenticated request: %d", code)
	}
	for _, mode := range []string{"ok", "nonce", "audience", "issuer", "expired", "signature", "unverified", "not-allowed", "wrong-browser"} {
		begin := request("GET", "/auth/login", nil)
		dst, err := url.Parse(begin.Header().Get("Location"))
		if begin.Code != 302 || err != nil || !strings.HasPrefix(dst.String(), provider.URL+"/authorize?") {
			t.Fatalf("authorization redirect: %d, %v", begin.Code, err)
		}
		q := dst.Query()
		if q.Get("state") == "" || q.Get("nonce") == "" || q.Get("code_challenge_method") != "S256" || q.Get("code_challenge") == "" || q.Get("redirect_uri") != callback {
			t.Fatal("redirect lacks the OIDC/PKCE binding")
		}
		cookies := begin.Result().Cookies()
		if len(cookies) != 1 || !cookies[0].Secure || !cookies[0].HttpOnly || cookies[0].SameSite != http.SameSiteLaxMode {
			t.Fatal("OIDC state needs a secure, short-lived browser cookie")
		}
		browser := cookies[0]
		if mode == "wrong-browser" {
			browser = nil
		}
		code := q.Get("nonce")
		requests.Store(code, grant{q.Get("code_challenge"), q.Get("nonce"), mode})
		path := "/auth/callback?" + url.Values{"code": {code}, "state": {q.Get("state")}}.Encode()
		response := request("GET", path, browser)
		var session *http.Cookie
		for _, c := range response.Result().Cookies() {
			if c.Name == sessionCookie {
				session = c
			}
		}
		if mode == "ok" {
			if response.Code != 200 || session == nil || !session.Secure || session.SameSite != http.SameSiteStrictMode || request("GET", "/api/overview", session).Code != 404 {
				t.Fatalf("valid signed code did not create a usable session: %d", response.Code)
			}
			if code := request("GET", path, browser).Code; code != 403 {
				t.Fatalf("callback replay returned %d", code)
			}
		} else if response.Code != 403 || session != nil {
			t.Fatalf("%s callback was not refused: %d", mode, response.Code)
		}
	}
	first := request("GET", "/auth/login", nil).Result().Cookies()[0]
	for range 1000 {
		if code := request("GET", "/auth/login", nil).Code; code != 302 {
			t.Fatalf("pending sign-in returned %d", code)
		}
	}
	if _, exists := auth.oidc.pending[first.Value]; exists || len(auth.oidc.pending) != 1000 {
		t.Fatal("pending sign-ins did not evict the oldest attempt")
	}
}
