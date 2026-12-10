package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestPasswordSessionProtectsTasks(t *testing.T) {
	db, _, dir, id := taskStore(t)
	h := webRoutes("test", db, dir, "fixture-only", true, fixtureLimits())
	const tasks = "/api/tasks?scope=all"
	request := func(method, path, body string, cookie *http.Cookie, headers map[string]string, want int) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		if cookie != nil {
			r.AddCookie(cookie)
		}
		for k, v := range headers {
			r.Header.Set(k, v)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("%s %s: got HTTP %d, want %d", method, path, w.Code, want)
		}
		if w.Header().Get("Cache-Control") != "no-store" {
			t.Fatal("API response must not be cached")
		}
		return w
	}
	request("GET", tasks, "", nil, nil, 401)
	request("GET", "/api/task?id="+id, "", nil, nil, 401)
	request("GET", tasks, "", &http.Cookie{Name: "lists_session", Value: "unknown"}, nil, 401)
	request("POST", "/api/login", `{"password":"wrong"}`, nil, nil, 401)
	login := request("POST", "/api/login", `{"password":"fixture-only"}`, nil, nil, 200)
	res := login.Result()
	defer res.Body.Close()
	cookies := res.Cookies()
	if len(cookies) != 1 {
		t.Fatalf("issued %d cookies, want one", len(cookies))
	}
	cookie := cookies[0]
	if cookie.Name != "lists_session" || len(cookie.Value) != 64 || !cookie.Secure || !cookie.HttpOnly ||
		cookie.Path != "/" || cookie.SameSite != http.SameSiteStrictMode || cookie.MaxAge != 30*24*60*60 {
		t.Fatal("session cookie does not match the Rust contract")
	}
	w := request("GET", tasks, "", cookie, nil, 200)
	var rows []struct{ ID, Title string }
	if err := json.Unmarshal(w.Body.Bytes(), &rows); err != nil {
		t.Fatal(err)
	}
	if len(rows) != 2 || rows[1].ID != id || rows[1].Title != "Original title" {
		t.Fatalf("authenticated task read did not return the fixture: %#v", rows)
	}
	request("GET", "/api/tasks?scope=invalid", "", cookie, nil, 400)
	request("GET", "/api/task?id=missing", "", cookie, nil, 404)
	request("GET", tasks, "", cookie, map[string]string{"Authorization": "Bearer fixture-unknown"}, 401)
	request("POST", "/api/logout", "", cookie, nil, 400)
	request("POST", "/api/logout", "", cookie, map[string]string{"X-Lists": "1"}, 200)
	request("GET", tasks, "", cookie, nil, 401)
}

func TestLoginLimitsAndNoImplicitPasswordlessMode(t *testing.T) {
	h := webRoutes("test", nil, "", "fixture-only", false, fixtureLimits())
	login := func(h http.Handler, body string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest("POST", "/api/login", strings.NewReader(body)))
		return w
	}
	if w := login(h, strings.Repeat("x", 4097)); w.Code != 413 {
		t.Fatalf("oversized body: %d, want 413", w.Code)
	}
	for range 5 {
		if w := login(h, `{"password":"wrong"}`); w.Code != 401 {
			t.Fatalf("failed login: %d, want 401", w.Code)
		}
	}
	if w := login(h, `{"password":"fixture-only"}`); w.Code != 429 || w.Header().Get("Retry-After") == "" {
		t.Fatalf("rate-limited login: %d, want 429 with Retry-After", w.Code)
	}
	if w := login(webRoutes("test", nil, "", "", false, fixtureLimits()), `{}`); w.Code != 401 || w.Header().Get("Set-Cookie") != "" {
		t.Fatalf("missing auth configuration issued a session or unexpected status %d", w.Code)
	}
}
