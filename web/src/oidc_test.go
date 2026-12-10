package main

import (
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestStandaloneOIDCSignIn(t *testing.T) {
	db, _, dir, _ := taskStore(t)
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	const clientID = "lists-fixture"
	const publicURL = "https://lists.example.test"
	const callback = publicURL + "/auth/callback"
	type grant struct{ challenge, nonce, mode string }
	var grants sync.Map
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		issuer := "http://" + r.Host
		switch r.URL.Path {
		case "/.well-known/openid-configuration":
			apiJSON(w, 200, map[string]any{
				"issuer": issuer, "authorization_endpoint": issuer + "/authorize",
				"token_endpoint": issuer + "/token", "jwks_uri": issuer + "/keys",
				"id_token_signing_alg_values_supported": []string{"RS256"},
			})
		case "/keys":
			apiJSON(w, 200, map[string]any{"keys": []map[string]string{{
				"kty": "RSA", "kid": "fixture", "use": "sig", "alg": "RS256",
				"n": base64.RawURLEncoding.EncodeToString(key.N.Bytes()), "e": "AQAB",
			}}})
		case "/token":
			if err := r.ParseForm(); err != nil {
				apiError(w, 400, "invalid form")
				return
			}
			value, exists := grants.LoadAndDelete(r.Form.Get("code"))
			proof := sha256.Sum256([]byte(r.Form.Get("code_verifier")))
			if !exists || r.Form.Get("client_id") != clientID || r.Form.Get("redirect_uri") != callback ||
				r.Form.Get("grant_type") != "authorization_code" || value.(grant).challenge != base64.RawURLEncoding.EncodeToString(proof[:]) {
				apiError(w, 400, "unexpected code exchange")
				return
			}
			g := value.(grant)
			claims := map[string]any{
				"iss": issuer, "aud": clientID, "sub": "other-user", "nonce": g.nonce,
				"exp": time.Now().Add(time.Minute).Unix(), "iat": time.Now().Unix(),
				"email": "allowed@example.org", "email_verified": true,
			}
			switch g.mode {
			case "subject":
				claims["sub"] = "fixture-user"
				delete(claims, "email")
			case "nonce":
				claims["nonce"] = "wrong"
			case "audience":
				claims["aud"] = "other-client"
			case "authorized-party":
				claims["aud"] = []string{clientID, "other-client"}
				claims["azp"] = "other-client"
			case "issuer":
				claims["iss"] = "https://other.example.test"
			case "expired":
				claims["exp"] = time.Now().Add(-time.Minute).Unix()
			case "unverified":
				claims["email_verified"] = false
			case "missing-verification":
				delete(claims, "email_verified")
			case "not-allowed":
				claims["email"] = "another@example.org"
			}
			header := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"RS256","kid":"fixture"}`))
			body, err := json.Marshal(claims)
			if err != nil {
				t.Error(err)
				return
			}
			unsigned := header + "." + base64.RawURLEncoding.EncodeToString(body)
			digest := sha256.Sum256([]byte(unsigned))
			signature, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, digest[:])
			if err != nil {
				t.Error(err)
				return
			}
			if g.mode == "signature" {
				signature[0] ^= 1
			}
			apiJSON(w, 200, map[string]string{
				"access_token": "fixture-access", "token_type": "Bearer",
				"id_token": unsigned + "." + base64.RawURLEncoding.EncodeToString(signature),
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer provider.Close()

	binary := buildStandaloneGoWeb(t)
	env := map[string]string{
		"LISTS_WEB_PASSWORD": "", "LISTS_WEB_URL": publicURL, "LISTS_OIDC_ISSUER": provider.URL, "LISTS_OIDC_CLIENT_ID": clientID,
	}
	if out, err := runStandaloneGoExit(t, binary, dir, env); err == nil || !strings.Contains(out, "OIDC needs LISTS_OIDC_ALLOW") {
		t.Fatalf("server did not refuse OIDC without an allowlist: %v: %s", err, out)
	}
	env["LISTS_OIDC_ALLOW"] = "Allowed@example.org, fixture-user"
	process := startWebProcess(t, binary, dir, env)
	client := handoffLoopbackClient(5 * time.Second)
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	defer client.CloseIdleConnections()
	request := func(t *testing.T, method, path, body string, cookie *http.Cookie, status int) (*http.Response, string) {
		t.Helper()
		req, err := http.NewRequestWithContext(t.Context(), method, process.base+path, strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		if cookie != nil {
			req.AddCookie(cookie)
		}
		if method == "POST" {
			req.Header.Set("X-Lists", "1")
		}
		res, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		raw, err := io.ReadAll(res.Body)
		if err != nil {
			t.Fatal(err)
		}
		if res.StatusCode != status {
			t.Fatalf("%s %s: HTTP %d, want %d", method, req.URL.Path, res.StatusCode, status)
		}
		return res, string(raw)
	}
	_, raw := request(t, "GET", "/auth/methods", "", nil, 200)
	var methods map[string]bool
	if err := json.Unmarshal([]byte(raw), &methods); err != nil || len(methods) != 2 || !methods["oidc"] || methods["password"] {
		t.Fatalf("OIDC-only methods: %q: %v", raw, err)
	}
	const tasks = "/api/tasks?scope=all"
	request(t, "GET", tasks, "", nil, 401)
	request(t, "POST", "/api/login", `{"password":"fixture-only"}`, nil, 401)

	begin := func(t *testing.T, cookie *http.Cookie) (*http.Cookie, url.Values) {
		t.Helper()
		res, _ := request(t, "GET", "/auth/login", "", cookie, 302)
		dst, err := res.Location()
		if err != nil || !strings.HasPrefix(dst.String(), provider.URL+"/authorize?") {
			t.Fatalf("unexpected authorization redirect: %v, %v", dst, err)
		}
		q := dst.Query()
		if q.Get("state") == "" || q.Get("nonce") == "" || q.Get("code_challenge_method") != "S256" ||
			q.Get("code_challenge") == "" || q.Get("redirect_uri") != callback {
			t.Fatal("redirect lacks an OIDC or PKCE binding")
		}
		cookies := res.Cookies()
		if len(cookies) != 1 || !cookies[0].Secure || !cookies[0].HttpOnly || cookies[0].SameSite != http.SameSiteLaxMode {
			t.Fatal("OIDC browser binding cookie is missing or unsafe")
		}
		return cookies[0], q
	}
	callbackPath := func(q url.Values, mode string) string {
		code := q.Get("nonce")
		grants.Store(code, grant{q.Get("code_challenge"), q.Get("nonce"), mode})
		t.Cleanup(func() { grants.Delete(code) })
		return "/auth/callback?" + url.Values{"state": {q.Get("state")}, "code": {code}}.Encode()
	}
	for _, mode := range []string{"email", "subject", "nonce", "audience", "authorized-party", "issuer", "expired", "signature",
		"unverified", "missing-verification", "not-allowed", "other-browser"} {
		t.Run(mode, func(t *testing.T) {
			browser, q := begin(t, nil)
			path := callbackPath(q, mode)
			if mode != "email" && mode != "subject" {
				if mode == "other-browser" {
					browser, _ = begin(t, nil)
				}
				res, _ := request(t, "GET", path, "", browser, 403)
				if len(res.Cookies()) != 0 {
					t.Fatal("refused callback issued a cookie")
				}
				return
			}
			res, page := request(t, "GET", path, "", browser, 200)
			var session *http.Cookie
			for _, cookie := range res.Cookies() {
				if cookie.Name == sessionCookie {
					session = cookie
				}
			}
			if session == nil || !session.Secure || !session.HttpOnly || session.SameSite != http.SameSiteStrictMode ||
				!strings.Contains(page, "location.replace('/')") {
				t.Fatal("OIDC success did not issue the browser's regular session")
			}
			request(t, "GET", tasks, "", session, 200)
			request(t, "GET", path, "", browser, 403)
			request(t, "POST", "/api/logout", "", session, 200)
			request(t, "GET", tasks, "", session, 401)
		})
	}

	browser, first := begin(t, nil)
	_, second := begin(t, browser)
	for range 999 {
		begin(t, browser)
	}
	request(t, "GET", callbackPath(first, "email"), "", browser, 403)
	request(t, "GET", callbackPath(second, "email"), "", browser, 200)
}
