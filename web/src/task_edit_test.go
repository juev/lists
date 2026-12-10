package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"strings"
	"testing"
)

func TestTaskEditsUndoPerSession(t *testing.T) {
	db, _, dir, id := taskStore(t)
	ctx, base := rustTaskServer(t, dir)
	goWeb := webRoutes("test", db, dir, "fixture-only", false, fixtureLimits())
	login := func() *http.Cookie {
		t.Helper()
		w := httptest.NewRecorder()
		goWeb.ServeHTTP(w, httptest.NewRequest("POST", "/api/login", strings.NewReader(`{"password":"fixture-only"}`)))
		res := w.Result()
		defer res.Body.Close()
		if cookies := res.Cookies(); w.Code == 200 && len(cookies) == 1 {
			return cookies[0]
		}
		t.Fatalf("fixture login: HTTP %d", w.Code)
		return nil
	}
	a, b := login(), login()
	post := func(cookie *http.Cookie, op string, value any, guarded bool, status int) map[string]any {
		t.Helper()
		body, err := json.Marshal(map[string]any{"op": op, "id": id, "value": value})
		if err != nil {
			t.Fatal(err)
		}
		r := httptest.NewRequest("POST", "/api/call", strings.NewReader(string(body)))
		if cookie != nil {
			r.AddCookie(cookie)
		}
		if guarded {
			r.Header.Set("X-Lists", "1")
		}
		w := httptest.NewRecorder()
		goWeb.ServeHTTP(w, r)
		if w.Code != status {
			t.Fatalf("Go %s: HTTP %d, want %d", op, w.Code, status)
		}
		var result map[string]any
		if err := json.NewDecoder(w.Body).Decode(&result); err != nil {
			t.Fatal(err)
		}
		return result
	}
	read := func(field string, want any) {
		t.Helper()
		r, err := http.NewRequestWithContext(ctx, "GET", base+"/api/task?id="+url.QueryEscape(id), nil)
		if err != nil {
			t.Fatal(err)
		}
		res, err := http.DefaultClient.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		var got struct{ Task map[string]any }
		if err := json.NewDecoder(res.Body).Decode(&got); err != nil {
			t.Fatal(err)
		}
		if res.StatusCode != 200 || !reflect.DeepEqual(got.Task[field], want) {
			t.Fatalf("Rust %s readback = %d %v, want %v", field, res.StatusCode, got.Task[field], want)
		}
	}
	title := func(want string) { t.Helper(); read("title", want) }
	set := func(cookie *http.Cookie, value string) {
		t.Helper()
		if got := post(cookie, "setTitle", value, true, 200)["ok"]; got != true {
			t.Fatalf("setTitle ok = %v", got)
		}
	}
	undo := func(cookie *http.Cookie, want float64) {
		t.Helper()
		if got := post(cookie, "undo", "", true, 200)["changed"]; got != want {
			t.Fatalf("undo changed = %v, want %v", got, want)
		}
	}
	post(nil, "setTitle", "not authorized", true, 401)
	post(a, "setTitle", "no header", false, 400)
	title("Original title")
	set(a, " first ")
	title("first")
	set(a, "second")
	undo(b, 0)
	title("second")
	set(b, "third")
	undo(a, 0)
	title("third")
	undo(b, 1)
	title("second")
	set(a, "fourth")
	set(a, "fifth")
	undo(a, 1)
	title("second")
	undo(a, 0)
	set(a, "earlier edit")
	set(b, "later edit")
	undo(b, 1)
	title("earlier edit")
	undo(a, 1)
	title("second")
	set(a, "Check independent text fields")
	for _, notes := range []string{" First note \n", "\n 🚲 **Second note** \n"} {
		if got := post(a, "setNotes", notes, true, 200)["ok"]; got != true {
			t.Fatalf("setNotes ok = %v", got)
		}
		read("notes", notes)
	}
	undo(a, 1)
	read("notes", "")
	title("Check independent text fields")
	undo(a, 1)
	title("second")
	set(a, "first session edit")
	set(b, "interleaved edit")
	set(a, "last edit")
	undo(a, 1)
	title("interleaved edit")
	undo(b, 1)
	title("first session edit")
	undo(a, 1)
	title("second")

	read("priority", float64(0))
	for _, edit := range []struct {
		value any
		want  float64
	}{{1, 1}, {3, 3}, {9, 0}} {
		if got := post(a, "setPriority", edit.value, true, 200)["ok"]; got != true {
			t.Fatalf("setPriority ok = %v", got)
		}
		read("priority", edit.want)
	}
	undo(a, 1)
	read("priority", float64(3))
	undo(a, 1)
	read("priority", float64(1))
	undo(a, 1)
	read("priority", float64(0))

	for _, edit := range []struct{ op, field, value string }{
		{"setDue", "due", "2024-02-29"},
		{"setStart", "start", "2024-2-9T9:5"},
		{"setRemind", "remind", "+2024-02-29T 9:05"},
	} {
		post(a, edit.op, edit.value, true, 200)
		read(edit.field, edit.value)
		for _, bad := range []string{"2023-02-29", "2024-02-29T24:00", "2024-02-29T09:05Z"} {
			post(a, edit.op, bad, true, 400)
			read(edit.field, edit.value)
		}
		post(a, edit.op, nil, true, 200)
		read(edit.field, nil)
		undo(a, 1)
		read(edit.field, edit.value)
		undo(a, 1)
		read(edit.field, nil)
	}

	post(a, "addTag", " ##ТЕГ ", true, 200)
	post(a, "addTag", "#ΟΣ", true, 200)
	read("tags", []any{"ος", "тег"})
	post(a, "addTag", "two words", true, 400)
	post(a, "addTag", strings.Repeat("я", 99), true, 400)
	post(a, "removeTag", "#Тег", true, 200)
	read("tags", []any{"ος"})
	undo(a, 1)
	read("tags", []any{"ος", "тег"})
	undo(a, 1)
	read("tags", []any{"тег"})
	undo(a, 1)
	read("tags", []any{})

	post(a, "setDue", "2024-01-31T09:05", true, 200)
	post(a, "setRepeat", map[string]any{"freq": "monthly", "interval": 0}, true, 200)
	monthly := map[string]any{"freq": "monthly", "interval": float64(1), "monthday": float64(31), "from_done": false}
	read("repeat", monthly)
	for _, invalid := range []any{
		map[string]any{"freq": "weekly"},
		map[string]any{"freq": "invalid", "interval": 1},
		map[string]any{"freq": "weekly", "interval": 1, "weekdays": []any{nil}},
		map[string]any{"freq": "weekly", "interval": 1, "from_done": nil},
	} {
		post(a, "setRepeat", invalid, true, 400)
		read("repeat", monthly)
	}
	weekly := map[string]any{"freq": "weekly", "interval": float64(2), "weekdays": []any{float64(1), float64(5)}, "count": float64(3), "from_done": true}
	post(a, "setRepeat", weekly, true, 200)
	read("repeat", weekly)
	undo(a, 1)
	read("repeat", monthly)
	post(a, "setRepeat", nil, true, 200)
	read("repeat", nil)
	undo(a, 1)
	read("repeat", monthly)
	undo(a, 1)
	read("repeat", nil)
}
