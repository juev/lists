package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"reflect"
	"strings"
	"testing"
)

func TestTaskScopesMatchRust(t *testing.T) {
	db, cli, dir, completed := taskStore(t)
	add := func(title string) string {
		t.Helper()
		out, err := exec.CommandContext(t.Context(), cli, dir, "add", title).CombinedOutput()
		if err != nil {
			t.Fatalf("seed task: %v: %s", err, out)
		}
		return strings.TrimSpace(string(out))
	}
	declined, deleted := add("Declined 🌿"), add("Deleted 🌿")
	future := add("Future task")
	ctx, base := rustTaskServer(t, dir)
	client := http.Client{Transport: &http.Transport{}}
	defer client.CloseIdleConnections()
	for _, action := range []map[string]string{
		{"op": "complete", "id": completed},
		{"op": "wontDo", "id": declined},
		{"op": "delete", "id": deleted},
		{"op": "setDue", "id": future, "value": "2099-12-31"},
	} {
		body, err := json.Marshal(action)
		if err != nil {
			t.Fatal(err)
		}
		r, err := http.NewRequestWithContext(ctx, "POST", base+"/api/call", bytes.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		r.Header.Set("X-Lists", "1")
		res, err := client.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != 200 {
			t.Fatalf("fixture mutation %s: %s", action["op"], res.Status)
		}
	}
	goWeb := webRoutes("test", db, "fixture-only", false)
	login := httptest.NewRecorder()
	goWeb.ServeHTTP(login, httptest.NewRequest("POST", "/api/login", strings.NewReader(`{"password":"fixture-only"}`)))
	res := login.Result()
	res.Body.Close()
	cookies := res.Cookies()
	if login.Code != 200 || len(cookies) != 1 {
		t.Fatalf("fixture login: HTTP %d, %d cookies", login.Code, len(cookies))
	}
	for _, scope := range []struct {
		name string
		ids  []string
	}{
		{"completed", []string{completed, declined}},
		{"wontdo", []string{declined}},
		{"trash", []string{deleted}},
		{"upcoming", []string{future}},
	} {
		t.Run(scope.name, func(t *testing.T) {
			path := "/api/tasks?scope=" + scope.name
			r, err := http.NewRequestWithContext(ctx, "GET", base+path, nil)
			if err != nil {
				t.Fatal(err)
			}
			res, err := client.Do(r)
			if err != nil {
				t.Fatal(err)
			}
			defer res.Body.Close()
			if res.StatusCode != 200 {
				t.Fatalf("Rust %s: %s", scope.name, res.Status)
			}
			var want []map[string]any
			d := json.NewDecoder(res.Body)
			d.UseNumber()
			if err := d.Decode(&want); err != nil {
				t.Fatal(err)
			}
			if len(want) != len(scope.ids) {
				t.Fatalf("Rust fixture %s: got %d rows, want %d", scope.name, len(want), len(scope.ids))
			}
			for _, id := range scope.ids {
				present := false
				for _, row := range want {
					present = present || row["id"] == id
				}
				if !present {
					t.Fatalf("Rust fixture missing task %s", id)
				}
			}

			w := httptest.NewRecorder()
			r = httptest.NewRequest("GET", path, nil)
			r.AddCookie(cookies[0])
			goWeb.ServeHTTP(w, r)
			if w.Code != 200 {
				t.Fatalf("Go %s: HTTP %d", scope.name, w.Code)
			}
			var got []map[string]any
			d = json.NewDecoder(w.Body)
			d.UseNumber()
			if err := d.Decode(&got); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(got, want) {
				t.Errorf("Go rows differ from Rust\nGot: %#v\nWant: %#v", got, want)
			}
		})
	}
}
