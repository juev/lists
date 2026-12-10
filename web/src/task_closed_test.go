package main

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os/exec"
	"reflect"
	"strings"
	"testing"
)

func TestTaskScopesMatchRust(t *testing.T) {
	db, cli, dir, completed := taskStore(t)
	var original string
	if err := db.QueryRowContext(t.Context(), `SELECT id FROM tasks WHERE title='Keep this task'`).Scan(&original); err != nil {
		t.Fatal(err)
	}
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
	undated := add("Undated task")
	inbox := add("Still in Inbox")
	later := add("Later in due order")

	ctx, base := rustTaskServer(t, dir)
	client := http.Client{Transport: &http.Transport{}}
	defer client.CloseIdleConnections()
	callRustAt := func(t *testing.T, base string, action map[string]any) map[string]any {
		t.Helper()
		body, err := json.Marshal(action)
		if err != nil {
			t.Fatal(err)
		}
		r, err := http.NewRequestWithContext(t.Context(), "POST", base+"/api/call", bytes.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		r.Header.Set("X-Lists", "1")
		res, err := client.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		if res.StatusCode != 200 {
			t.Fatalf("fixture mutation %v: %s", action["op"], res.Status)
		}
		var data map[string]any
		if err := json.NewDecoder(res.Body).Decode(&data); err != nil {
			t.Fatal(err)
		}
		return data
	}
	callRust := func(action map[string]any) map[string]any { return callRustAt(t, base, action) }
	list, ok := callRust(map[string]any{"op": "createList", "name": "Fixture"})["id"].(string)
	if !ok || list == "" {
		t.Fatal("Rust did not create the list")
	}
	project, ok := callRust(map[string]any{"op": "createProject", "title": "Fixture project"})["id"].(string)
	if !ok || project == "" {
		t.Fatal("Rust did not create the project")
	}
	child, ok := callRust(map[string]any{"op": "quickAdd", "scope": "project:" + project, "text": "Task in project"})["id"].(string)
	if !ok || child == "" {
		t.Fatal("Rust did not create the project task")
	}
	subtask := callRust(map[string]any{"op": "addSubtask", "parent": original, "title": "МОЛОКО"})["id"]
	callRust(map[string]any{"op": "addSubtask", "parent": original, "title": "ХЛЕБ"})
	for _, action := range []map[string]any{
		{"op": "setKeepDone", "value": 0},
		{"op": "complete", "id": completed},
		{"op": "wontDo", "id": declined},
		{"op": "delete", "id": deleted},
		{"op": "setDue", "id": future, "value": "2099-12-31"},
		{"op": "moveToList", "id": future, "list": list},
		{"op": "moveToList", "id": undated, "list": list},
		{"op": "setListSort", "id": list, "value": "due"},
		{"op": "setDue", "id": project, "value": "2000-01-01"},
		{"op": "setStart", "id": inbox, "value": "2000-02-01"},
		{"op": "setStart", "id": later, "value": "2000-03-01"},
		{"op": "setNotes", "id": child, "value": "ΟΣ and İSTANBUL + 100%"},
		{"op": "setNotes", "id": deleted, "value": "ΟΣ and İSTANBUL + 100%"},
		{"op": "addTag", "id": child, "value": "тег"},
		{"op": "addTag", "id": future, "value": "тег"},
		{"op": "addTag", "id": completed, "value": "тег"},
		{"op": "addTag", "id": deleted, "value": "тег"},
		{"op": "setPriority", "id": future, "value": 3},
	} {
		callRust(action)
	}
	saveFilter := func(spec map[string]any) string {
		t.Helper()
		id, ok := callRust(map[string]any{"op": "createFilter", "name": "Fixture filter", "spec": spec})["id"].(string)
		if !ok || id == "" {
			t.Fatal("Rust did not create the saved filter")
		}
		return id
	}
	filtered := saveFilter(map[string]any{
		"due": map[string]any{"kind": "overdue"}, "list_ids": []string{"inbox"},
		"tags": []string{"#ТЕГ"}, "text": "İSTANBUL TASK",
	})
	next := saveFilter(map[string]any{"due": map[string]any{"kind": "next", "days": 7}, "tags": []string{"тег"}})
	done := saveFilter(map[string]any{"status": "done", "tags": []string{"тег"}})
	priority := saveFilter(map[string]any{"min_priority": "high", "tags": []string{"тег"}})

	goWeb := webRoutes("test", db, dir, "fixture-only", false, fixtureLimits())
	login := httptest.NewRecorder()
	goWeb.ServeHTTP(login, httptest.NewRequest("POST", "/api/login", strings.NewReader(`{"password":"fixture-only"}`)))
	res := login.Result()
	res.Body.Close()
	cookies := res.Cookies()
	if login.Code != 200 || len(cookies) != 1 {
		t.Fatalf("fixture login: HTTP %d, %d cookies", login.Code, len(cookies))
	}
	t.Run("subtask-notes-refused", func(t *testing.T) {
		body, err := json.Marshal(map[string]any{"op": "setNotes", "id": subtask, "value": "Not a subtask field"})
		if err != nil {
			t.Fatal(err)
		}
		r := httptest.NewRequest("POST", "/api/call", bytes.NewReader(body))
		r.AddCookie(cookies[0])
		r.Header.Set("X-Lists", "1")
		w := httptest.NewRecorder()
		goWeb.ServeHTTP(w, r)
		if w.Code != 400 || !strings.Contains(w.Body.String(), "a subtask has a title only") {
			t.Fatalf("set subtask notes: HTTP %d %s", w.Code, w.Body.String())
		}
	})
	for _, scope := range []struct {
		name string
		ids  []string
	}{
		{"completed", []string{completed, declined}},
		{"wontdo", []string{declined}},
		{"trash", []string{deleted}},
		{"upcoming", []string{future}},
		{"list:" + list, []string{future, undated}},
		{"inbox", []string{original, inbox, later}},
		{"project:" + project, []string{child}},
		{"today", []string{child, inbox, later}},
		{"today-manual", []string{child, later, inbox}},
		{"search:KEEP THIS TASK", []string{original}},
		{"search:  молоко  ", []string{original}},
		{"search:ος and i\u0307stanbul + 100%", []string{child}},
		{"search:  ", nil},
		{"tag: ##ТЕГ ", []string{future, child}},
		{"filter:" + filtered, []string{child}},
		{"filter:" + next, []string{child}},
		{"filter:" + done, []string{completed}},
		{"filter:" + priority, []string{future}},
	} {
		t.Run(scope.name, func(t *testing.T) {
			query := scope.name
			if query == "today-manual" {
				callRust(map[string]any{"op": "setTodaySort", "value": "manual"})
				callRust(map[string]any{"op": "moveTodayTasks", "group": "current", "ids": []string{later}})
				query = "today"
			}
			path := "/api/tasks?scope=" + url.QueryEscape(query)
			r, err := http.NewRequestWithContext(ctx, "GET", base+path, nil)
			if err != nil {
				t.Fatal(err)
			}
			r.Header.Set("X-Lists-Zone", "0")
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
			if scope.name == "list:"+list && want[0]["id"] != future {
				t.Fatal("Rust fixture does not put the dated task before the undated task")
			}
			if strings.HasPrefix(query, "tag:") && want[0]["id"] != future {
				t.Fatal("Rust fixture did not sort tagged tasks by priority before effective date")
			}
			if scope.name == "project:"+project && (want[0]["due"] != nil || want[0]["effectiveDue"] != "2000-01-01") {
				t.Fatal("Rust fixture does not inherit the project's due date")
			}
			if query == "today" {
				if want[0]["id"] != child || want[0]["todayGroup"] != "overdue" || want[1]["id"] != scope.ids[1] ||
					want[1]["todayGroup"] != "current" || want[2]["id"] != scope.ids[2] || want[2]["todayGroup"] != "current" {
					t.Fatal("Rust fixture returned the wrong Today groups or order")
				}
			}
			if strings.Contains(query, "молоко") {
				found, ok := want[0]["found"].([]any)
				if !ok || len(found) != 1 {
					t.Fatal("Rust fixture did not include just the matching subtask")
				}
				if row, ok := found[0].(map[string]any); !ok || subtask == nil || row["id"] != subtask {
					t.Fatal("Rust fixture returned the wrong subtask")
				}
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
			r.Header.Set("X-Lists-Zone", "0")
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
	t.Run("overview", func(t *testing.T) {
		const path = "/api/overview"
		callRust(map[string]any{"op": "setTodaySort", "value": "manual"})
		r, err := http.NewRequestWithContext(ctx, "GET", base+path, nil)
		if err != nil {
			t.Fatal(err)
		}
		r.Header.Set("X-Lists-Zone", "0")
		res, err := client.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		var want, got map[string]any
		if res.StatusCode != 200 {
			t.Fatalf("Rust overview: %s", res.Status)
		}
		if err := json.NewDecoder(res.Body).Decode(&want); err != nil {
			t.Fatal(err)
		}
		counts, ok := want["counts"].(map[string]any)
		if !ok || counts["overdue"] != float64(1) || counts["upcoming"] != float64(1) || want["todaySort"] != "manual" {
			t.Fatal("Rust overview did not reflect the seeded tasks and sort order")
		}
		r = httptest.NewRequest("GET", path, nil)
		r.Header.Set("X-Lists-Zone", "0")
		r.AddCookie(cookies[0])
		w := httptest.NewRecorder()
		goWeb.ServeHTTP(w, r)
		if w.Code != 200 {
			t.Fatalf("Go overview: HTTP %d", w.Code)
		}
		if err := json.NewDecoder(w.Body).Decode(&got); err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(got, want) {
			t.Errorf("Go overview differs from Rust\nGo: %#v\nRust: %#v", got, want)
		}
	})
	t.Run("detail", func(t *testing.T) {
		callRust(map[string]any{"op": "setNotes", "id": original, "value": "# Heading\n\n🚲 **bold** and [link](https://example.com)\n\n> quote\n\n- [x] done\n\n```\ncode\n```\n\n| A | B |\n| - | - |\n| one | two |"})
		path := "/api/task?id=" + url.QueryEscape(original)
		r, err := http.NewRequestWithContext(ctx, "POST", base+"/api/upload?task="+url.QueryEscape(original)+"&name=fixture.pdf", strings.NewReader("%PDF-1.4\n"))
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
			t.Fatalf("Rust fixture upload: %s", res.Status)
		}
		r, err = http.NewRequestWithContext(ctx, "GET", base+path, nil)
		if err != nil {
			t.Fatal(err)
		}
		res, err = client.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		var want, got map[string]any
		if res.StatusCode != 200 {
			t.Fatalf("Rust detail: %s", res.Status)
		}
		if err := json.NewDecoder(res.Body).Decode(&want); err != nil {
			t.Fatal(err)
		}
		for key, count := range map[string]int{"tables": 1, "subtasks": 2, "attachments": 1} {
			if items, ok := want[key].([]any); !ok || len(items) != count {
				t.Fatalf("Rust fixture: want %d %s, got %v", count, key, want[key])
			}
		}
		r = httptest.NewRequest("GET", path, nil)
		r.AddCookie(cookies[0])
		w := httptest.NewRecorder()
		goWeb.ServeHTTP(w, r)
		if w.Code != 200 {
			t.Fatalf("Go detail: HTTP %d", w.Code)
		}
		if err := json.NewDecoder(w.Body).Decode(&got); err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(got, want) {
			t.Errorf("Go detail differs from Rust\nGo: %#v\nRust: %#v", got, want)
		}
		files, ok := want["attachments"].([]any)
		if !ok || len(files) != 1 {
			t.Fatal("Rust detail did not include the uploaded attachment")
		}
		file, ok := files[0].(map[string]any)
		attachment, _ := file["id"].(string)
		if !ok || attachment == "" {
			t.Fatal("Rust detail did not identify the uploaded attachment")
		}
		filePath := "/api/file?task=" + url.QueryEscape(original) + "&id=" + url.QueryEscape(attachment)
		for _, check := range []struct {
			path   string
			cookie *http.Cookie
			status int
		}{
			{filePath, nil, 401},
			{"/api/file?task=" + url.QueryEscape(inbox) + "&id=" + url.QueryEscape(attachment), cookies[0], 404},
		} {
			r := httptest.NewRequest("GET", check.path, nil)
			if check.cookie != nil {
				r.AddCookie(check.cookie)
			}
			w := httptest.NewRecorder()
			goWeb.ServeHTTP(w, r)
			if w.Code != check.status {
				t.Fatalf("Go file guard: HTTP %d, want %d", w.Code, check.status)
			}
		}
		for _, tc := range []struct {
			name, method, query, rangeHeader, body string
			status                                 int
		}{
			{"download", "GET", "", "", "%PDF-1.4\n", 200},
			{"partial preview", "GET", "&view=1", "bytes=0-3", "%PDF", 206},
			{"head", "HEAD", "", "", "", 200},
			{"unsatisfiable", "GET", "", "bytes=99-", "", 416},
		} {
			t.Run(tc.name, func(t *testing.T) {
				r, err := http.NewRequestWithContext(ctx, tc.method, base+filePath+tc.query, nil)
				if err != nil {
					t.Fatal(err)
				}
				r.Header.Set("Range", tc.rangeHeader)
				res, err := client.Do(r)
				if err != nil {
					t.Fatal(err)
				}
				defer res.Body.Close()
				if res.StatusCode != tc.status {
					t.Fatalf("Rust file: %s, want HTTP %d", res.Status, tc.status)
				}
				r = httptest.NewRequest(tc.method, filePath+tc.query, nil)
				r.AddCookie(cookies[0])
				r.Header.Set("Range", tc.rangeHeader)
				w := httptest.NewRecorder()
				goWeb.ServeHTTP(w, r)
				if w.Code != tc.status {
					t.Fatalf("Go file: HTTP %d, want %d", w.Code, tc.status)
				}
				for _, key := range []string{"Accept-Ranges", "Content-Range", "Content-Disposition", "Content-Type", "Content-Security-Policy", "X-Content-Type-Options", "Referrer-Policy", "Cache-Control"} {
					if value := res.Header.Get(key); w.Header().Get(key) != value {
						t.Errorf("%s = %q, Rust: %q", key, w.Header().Get(key), value)
					}
				}
				if tc.status != 416 && w.Body.String() != tc.body {
					t.Errorf("Go body = %q, want %q", w.Body.String(), tc.body)
				}
			})
		}
		t.Run("remove-and-undo-attachment", func(t *testing.T) {
			for _, tc := range []struct {
				op     string
				status int
			}{{"removeAttachment", 404}, {"undo", 200}} {
				body, err := json.Marshal(map[string]any{"op": tc.op, "id": attachment})
				if err != nil {
					t.Fatal(err)
				}
				r := httptest.NewRequest("POST", "/api/call", bytes.NewReader(body))
				r.AddCookie(cookies[0])
				r.Header.Set("X-Lists", "1")
				w := httptest.NewRecorder()
				goWeb.ServeHTTP(w, r)
				if w.Code != 200 {
					t.Fatalf("%s: HTTP %d, want 200: %s", tc.op, w.Code, w.Body.String())
				}
				req, err := http.NewRequestWithContext(t.Context(), "GET", base+filePath, nil)
				if err != nil {
					t.Fatal(err)
				}
				res, err := client.Do(req)
				if err != nil {
					t.Fatal(err)
				}
				data, err := io.ReadAll(res.Body)
				res.Body.Close()
				if err != nil || res.StatusCode != tc.status || tc.status == 200 && string(data) != "%PDF-1.4\n" {
					t.Fatalf("Rust after %s: HTTP %d, %v", tc.op, res.StatusCode, err)
				}
			}
		})
		t.Run("duplicate-copies-children-and-attachment", func(t *testing.T) {
			action := map[string]any{"op": "duplicate", "id": original}
			want := callRustAt(t, base, action)
			var wantPos string
			if err := db.QueryRowContext(t.Context(), `SELECT pos FROM tasks WHERE id=?`, want["id"]).Scan(&wantPos); err != nil {
				t.Fatal(err)
			}
			callRustAt(t, base, map[string]any{"op": "undo"})
			body, err := json.Marshal(action)
			if err != nil {
				t.Fatal(err)
			}
			call := func(body []byte) map[string]any {
				t.Helper()
				r := httptest.NewRequest("POST", "/api/call", bytes.NewReader(body))
				r.AddCookie(cookies[0])
				r.Header.Set("X-Lists", "1")
				w := httptest.NewRecorder()
				goWeb.ServeHTTP(w, r)
				var value map[string]any
				if w.Code != 200 {
					t.Fatalf("Go %s: HTTP %d: %s", body, w.Code, w.Body.String())
				}
				if err := json.NewDecoder(w.Body).Decode(&value); err != nil {
					t.Fatal(err)
				}
				return value
			}
			got := call(body)
			id, ok := got["id"].(string)
			if !ok || id == original || id == want["id"] {
				t.Fatalf("bad copy id: %v", got["id"])
			}
			delete(want, "id")
			delete(got, "id")
			if !reflect.DeepEqual(want, got) {
				t.Fatalf("copy differs: Rust=%v, Go=%v", want, got)
			}
			var gotPos string
			if err := db.QueryRowContext(t.Context(), `SELECT pos FROM tasks WHERE id=?`, id).Scan(&gotPos); err != nil || wantPos != gotPos {
				t.Fatalf("copy position: Rust=%q, Go=%q: %v", wantPos, gotPos, err)
			}
			req, err := http.NewRequestWithContext(t.Context(), "GET", base+"/api/task?id="+url.QueryEscape(id), nil)
			if err != nil {
				t.Fatal(err)
			}
			res, err := client.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			defer res.Body.Close()
			var detail struct {
				Subtasks    []struct{ Title string }
				Attachments []struct{ ID, Name string }
			}
			if err := json.NewDecoder(res.Body).Decode(&detail); err != nil || res.StatusCode != 200 || len(detail.Subtasks) != 2 || detail.Subtasks[0].Title != "МОЛОКО" || detail.Subtasks[1].Title != "ХЛЕБ" || len(detail.Attachments) != 1 || detail.Attachments[0].ID == attachment || detail.Attachments[0].Name != "fixture.pdf" {
				t.Fatalf("Rust copy details: HTTP %d, %+v, %v", res.StatusCode, detail, err)
			}
			if call([]byte(`{"op":"undo"}`))["changed"] != float64(1) {
				t.Fatal("copy did not undo as one action")
			}
			var gone, fileGone, originalFileGone bool
			if err := db.QueryRowContext(t.Context(), `SELECT (SELECT eff_deleted FROM tasks WHERE id=?),
				(SELECT deleted FROM attachments WHERE id=?),(SELECT deleted FROM attachments WHERE id=?)`, id, detail.Attachments[0].ID, attachment).Scan(&gone, &fileGone, &originalFileGone); err != nil || !gone || !fileGone || originalFileGone {
				t.Fatalf("after undo: copy deleted=%v, copied file deleted=%v, original file deleted=%v: %v", gone, fileGone, originalFileGone, err)
			}
		})
	})
	callRust(map[string]any{"op": "setListSort", "id": list, "value": "title"})
	for path, status := range map[string]int{"list:" + list: 501, "list:missing": 404, "filter:missing": 404} {
		w := httptest.NewRecorder()
		r := httptest.NewRequest("GET", "/api/tasks?scope="+path, nil)
		r.AddCookie(cookies[0])
		goWeb.ServeHTTP(w, r)
		if w.Code != status {
			t.Errorf("Go %s: HTTP %d, want %d", path, w.Code, status)
		}
	}
	t.Run("trash-and-restore-parent", func(t *testing.T) {
		inherited := callRust(map[string]any{"op": "addSubtask", "parent": original, "title": "Still open"})["id"]
		callGo := func(op string, id any) {
			t.Helper()
			body, err := json.Marshal(map[string]any{"op": op, "id": id})
			if err != nil {
				t.Fatal(err)
			}
			r := httptest.NewRequest("POST", "/api/call", bytes.NewReader(body))
			r.AddCookie(cookies[0])
			r.Header.Set("X-Lists", "1")
			w := httptest.NewRecorder()
			goWeb.ServeHTTP(w, r)
			if w.Code != 200 {
				t.Fatalf("Go %s: HTTP %d, want 200: %s", op, w.Code, w.Body.String())
			}
		}
		hidden := func(id any, own, effective bool) {
			t.Helper()
			var gotOwn, gotEffective bool
			if err := db.QueryRowContext(t.Context(), `SELECT deleted,eff_deleted FROM tasks WHERE id=?`, id).Scan(&gotOwn, &gotEffective); err != nil {
				t.Fatal(err)
			}
			if gotOwn != own || gotEffective != effective {
				t.Fatalf("task %s deletion = %t/%t, want %t/%t", id, gotOwn, gotEffective, own, effective)
			}
		}
		callGo("delete", subtask)
		callGo("delete", original)
		hidden(original, true, true)
		hidden(subtask, true, true)
		hidden(inherited, false, true)
		callGo("restore", original)
		hidden(original, false, false)
		hidden(subtask, true, true)
		hidden(inherited, false, false)
		callGo("undo", "")
		hidden(original, true, true)
		callGo("undo", "")
		hidden(original, false, false)
		callGo("undo", "")
		hidden(subtask, false, false)
	})
	t.Run("complete-parent-as-one-undo", func(t *testing.T) {
		alreadyDone := callRust(map[string]any{"op": "addSubtask", "parent": original, "title": "Completed earlier"})["id"]
		callRust(map[string]any{"op": "complete", "id": alreadyDone})
		done := func(id any) sql.NullString {
			t.Helper()
			var result sql.NullString
			if err := db.QueryRowContext(t.Context(), `SELECT done FROM tasks WHERE id=?`, id).Scan(&result); err != nil {
				t.Fatal(err)
			}
			return result
		}
		previous := done(alreadyDone)
		if !previous.Valid || done(original).Valid || done(subtask).Valid {
			t.Fatal("invalid initial completion states")
		}
		call := func(session *http.Cookie, op string, id any, wantStatus int) map[string]any {
			t.Helper()
			body, err := json.Marshal(map[string]any{"op": op, "id": id})
			if err != nil {
				t.Fatal(err)
			}
			r := httptest.NewRequest("POST", "/api/call", bytes.NewReader(body))
			r.AddCookie(session)
			r.Header.Set("X-Lists", "1")
			w := httptest.NewRecorder()
			goWeb.ServeHTTP(w, r)
			if w.Code != wantStatus {
				t.Fatalf("Go %s: HTTP %d, want %d: %s", op, w.Code, wantStatus, w.Body.String())
			}
			var result map[string]any
			if err := json.NewDecoder(w.Body).Decode(&result); err != nil {
				t.Fatal(err)
			}
			return result
		}
		callGo := func(op string, wantStatus int) map[string]any {
			t.Helper()
			return call(cookies[0], op, original, wantStatus)
		}
		res := callGo("complete", 200)
		parent := done(original)
		if res["id"] != original || !parent.Valid || res["done"] != parent.String || done(subtask) != parent || done(alreadyDone) != previous {
			t.Fatal("completion must close only the open tasks with the same moment")
		}
		callGo("complete", 200)
		if callGo("undo", 200)["changed"] != float64(1) || done(original).Valid || done(subtask).Valid || done(alreadyDone) != previous {
			t.Fatal("one undo must restore only tasks closed together")
		}
		callGo("complete", 200)
		parent = done(original)
		// A second session changes the register without relying on a Rust
		// process whose in-memory clock did not observe the Go writes.
		other := tokenLogin(t, goWeb)
		call(other, "reopen", subtask, 200)
		if done(subtask).Valid {
			t.Fatal("the second session did not reopen the subtask")
		}
		if callGo("undo", 200)["changed"] != float64(0) || done(original) != parent || done(subtask).Valid || done(alreadyDone) != previous {
			t.Fatal("a stale group must be left entirely untouched")
		}
		call(other, "reopen", original, 200)
		wont := func(id any) bool {
			t.Helper()
			var result bool
			if err := db.QueryRowContext(t.Context(), `SELECT wont FROM tasks WHERE id=?`, id).Scan(&result); err != nil {
				t.Fatal(err)
			}
			return result
		}
		if result := callGo("wontDo", 200); result["wont"] != true || !wont(original) || !wont(subtask) || wont(alreadyDone) {
			t.Fatal("wontDo must close the parent and open subtasks only")
		}
		callGo("reopen", 200)
		if wont(original) || done(original).Valid || !wont(subtask) || !done(subtask).Valid {
			t.Fatal("reopen must touch only the selected task")
		}
		if callGo("undo", 200)["changed"] != float64(1) || !wont(original) || !wont(subtask) {
			t.Fatal("undo reopen must restore the parent's declined state")
		}
		if callGo("undo", 200)["changed"] != float64(1) || done(original).Valid || done(subtask).Valid || done(alreadyDone) != previous {
			t.Fatal("undo wontDo must restore the group")
		}
		callGo("complete", 200)
		together := done(original)
		callGo("undoClose", 200)
		if done(original).Valid || done(subtask).Valid || done(alreadyDone) != previous {
			t.Fatal("undoClose must reopen only the tasks closed together")
		}
		if callGo("undo", 200)["changed"] != float64(1) || done(original) != together || done(subtask) != together || done(alreadyDone) != previous {
			t.Fatal("undo must restore the grouped undoClose")
		}
		if callGo("undo", 200)["changed"] != float64(1) || done(original).Valid || done(subtask).Valid || done(alreadyDone) != previous {
			t.Fatal("the original group must still be undoable")
		}
	})
	t.Run("repeat-completion-advances-existing-task", func(t *testing.T) {
		child := callRust(map[string]any{"op": "addSubtask", "parent": original, "title": "Closed before the occurrence"})["id"]
		before := callRust(map[string]any{"op": "complete", "id": child})["done"]
		if before == nil {
			t.Fatal("fixture child is not closed")
		}
		repeat := map[string]any{"freq": "daily", "interval": 1, "count": 3}
		for _, action := range []map[string]any{
			{"op": "setDue", "id": original, "value": "2098-01-03T09:05"},
			{"op": "setStart", "id": original, "value": "2098-01-02"},
			{"op": "setRemind", "id": original, "value": "2098-01-02T10:15"},
			{"op": "setRepeat", "id": original, "value": repeat},
		} {
			callRust(action)
		}
		body, err := json.Marshal(map[string]any{"op": "complete", "id": original})
		if err != nil {
			t.Fatal(err)
		}
		r := httptest.NewRequest("POST", "/api/call", bytes.NewReader(body))
		r.AddCookie(cookies[0])
		r.Header.Set("X-Lists", "1")
		w := httptest.NewRecorder()
		goWeb.ServeHTTP(w, r)
		if w.Code != 200 {
			t.Fatalf("Go repeat completion: HTTP %d, want 200: %s", w.Code, w.Body.String())
		}
		var got map[string]any
		if err := json.NewDecoder(w.Body).Decode(&got); err != nil {
			t.Fatal(err)
		}
		if got["id"] != original || got["done"] != nil || got["due"] != "2098-01-04T09:05" || got["start"] != "2098-01-03" || got["remind"] != "2098-01-03T10:15" {
			t.Fatalf("advanced task = %v", got)
		}
		var count, records int
		if err := db.QueryRowContext(t.Context(), `SELECT json_extract(repeat,'$.count'), (SELECT count(*) FROM tasks log WHERE log.log_of=t.id AND log.done IS NOT NULL) FROM tasks t WHERE id=?`, original).Scan(&count, &records); err != nil {
			t.Fatal(err)
		}
		if count != 2 || records != 1 {
			t.Fatalf("count/records = %d/%d, want 2/1", count, records)
		}
		var record string
		if err := db.QueryRowContext(t.Context(), `SELECT id FROM tasks WHERE log_of=?`, original).Scan(&record); err != nil {
			t.Fatal(err)
		}
		var done sql.NullString
		readDone := func(id any) sql.NullString {
			t.Helper()
			if err := db.QueryRowContext(t.Context(), `SELECT done FROM tasks WHERE id=?`, id).Scan(&done); err != nil {
				t.Fatal(err)
			}
			return done
		}
		if readDone(child).Valid {
			t.Fatal("advancing the occurrence must reopen the child")
		}
		r = httptest.NewRequest("POST", "/api/call", strings.NewReader(`{"op":"undo"}`))
		r.AddCookie(cookies[0])
		r.Header.Set("X-Lists", "1")
		w = httptest.NewRecorder()
		goWeb.ServeHTTP(w, r)
		var undone struct{ Changed int }
		if err := json.NewDecoder(w.Body).Decode(&undone); err != nil || w.Code != 200 || undone.Changed != 1 {
			t.Fatalf("Go undo HTTP %d, %+v, %v", w.Code, undone, err)
		}
		if readDone(record).Valid || readDone(child).String != before {
			t.Fatal("undo must retain the inactive record and restore the child's original completion")
		}
		rust := callRust(map[string]any{"op": "complete", "id": original})
		if rust["due"] != got["due"] || rust["start"] != got["start"] || rust["remind"] != got["remind"] || !reflect.DeepEqual(rust["repeat"], got["repeat"]) {
			t.Fatal("the Rust and Go completion results differ")
		}
		if !readDone(record).Valid {
			t.Fatal("Rust must reuse the occurrence ID written by Go")
		}
		send := func(op string, id any) {
			t.Helper()
			body, err := json.Marshal(map[string]any{"op": op, "id": id})
			if err != nil {
				t.Fatal(err)
			}
			r := httptest.NewRequest("POST", "/api/call", bytes.NewReader(body))
			r.AddCookie(cookies[0])
			r.Header.Set("X-Lists", "1")
			w := httptest.NewRecorder()
			goWeb.ServeHTTP(w, r)
			if w.Code != 200 {
				t.Fatalf("Go %s: HTTP %d, want 200: %s", op, w.Code, w.Body.String())
			}
		}
		send("reopen", record)
		var oldDue string
		if err := db.QueryRowContext(t.Context(), `SELECT due FROM tasks WHERE id=?`, original).Scan(&oldDue); err != nil || oldDue != "2098-01-03T09:05" || readDone(record).Valid || readDone(child).String != before {
			t.Fatal("reopening the record must restore the parent dates and earlier child state")
		}
		send("wontDo", original)
		var skipped bool
		if err := db.QueryRowContext(t.Context(), `SELECT wont FROM tasks WHERE id=?`, record).Scan(&skipped); err != nil || !skipped {
			t.Fatalf("occurrence must be marked won't do: %v", err)
		}
		callRust(map[string]any{"op": "setDue", "id": original, "value": "2098-01-05T09:05"})
		send("undoClose", original)
		if err := db.QueryRowContext(t.Context(), `SELECT due FROM tasks WHERE id=?`, original).Scan(&oldDue); err != nil || oldDue != "2098-01-05T09:05" || !readDone(record).Valid {
			t.Fatal("undoClose must not overwrite a newer due date or deactivate the record")
		}
		callRust(map[string]any{"op": "setDue", "id": original, "value": "2098-01-04T09:05"})
		send("undoClose", original)
		if err := db.QueryRowContext(t.Context(), `SELECT due,json_extract(repeat,'$.count') FROM tasks WHERE id=?`, original).Scan(&oldDue, &count); err != nil || oldDue != "2098-01-03T09:05" || count != 3 || readDone(record).Valid || readDone(child).String != before {
			t.Fatal("undoClose on the original task must undo its latest occurrence")
		}
	})
	t.Run("add-subtask-is-readable-by-rust-and-undoable", func(t *testing.T) {
		older := callRust(map[string]any{"op": "addSubtask", "parent": future, "title": "Existing sibling"})["id"]
		callGo := func(action map[string]any, status int) *httptest.ResponseRecorder {
			t.Helper()
			body, err := json.Marshal(action)
			if err != nil {
				t.Fatal(err)
			}
			r := httptest.NewRequest("POST", "/api/call", bytes.NewReader(body))
			r.AddCookie(cookies[0])
			r.Header.Set("X-Lists", "1")
			w := httptest.NewRecorder()
			goWeb.ServeHTTP(w, r)
			if w.Code != status {
				t.Fatalf("Go %s: HTTP %d, want %d: %s", action["op"], w.Code, status, w.Body.String())
			}
			return w
		}
		r := callGo(map[string]any{"op": "addSubtask", "parent": future, "title": "  Собрать цифры  "}, 200)
		var created map[string]any
		if err := json.NewDecoder(r.Body).Decode(&created); err != nil {
			t.Fatal(err)
		}
		id, ok := created["id"].(string)
		if !ok || len(id) != 36 || id[14] != '7' || created["title"] != "Собрать цифры" || created["parent"] != future || created["list"] != list {
			t.Fatalf("unexpected created subtask: %+v", created)
		}
		callGo(map[string]any{"op": "addSubtask", "parent": id, "title": "nested too deep"}, 400)
		callGo(map[string]any{"op": "addSubtask", "parent": future, "title": "  "}, 400)
		readRust := func() []map[string]any {
			t.Helper()
			request, err := http.NewRequestWithContext(ctx, "GET", base+"/api/task?id="+url.QueryEscape(future), nil)
			if err != nil {
				t.Fatal(err)
			}
			res, err := client.Do(request)
			if err != nil {
				t.Fatal(err)
			}
			defer res.Body.Close()
			var card struct{ Subtasks []map[string]any }
			if err := json.NewDecoder(res.Body).Decode(&card); err != nil || res.StatusCode != 200 {
				t.Fatalf("Rust task readback: HTTP %d: %v", res.StatusCode, err)
			}
			return card.Subtasks
		}
		if found := readRust(); len(found) != 2 || found[0]["id"] != older || found[1]["id"] != id || found[1]["title"] != created["title"] {
			t.Fatalf("Rust did not see the Go-created child: %+v", found)
		}
		var undone struct{ Changed int }
		if err := json.NewDecoder(callGo(map[string]any{"op": "undo"}, 200).Body).Decode(&undone); err != nil || undone.Changed != 1 {
			t.Fatalf("Go undo: %+v, %v", undone, err)
		}
		if found := readRust(); len(found) != 1 || found[0]["id"] != older {
			t.Fatalf("Rust must see only the original child after undo: %+v", found)
		}
	})
	t.Run("quick-add-parses-and-places-like-rust", func(t *testing.T) {
		input := map[string]any{"op": "quickAdd", "scope": "list:" + list, "text": "Отчёт на 13.09.2098 в 9:05 !! #Квартал"}
		want := callRust(input)
		if want["title"] != "Отчёт" || want["due"] != "2098-09-13T09:05" || want["priority"] != float64(2) || !reflect.DeepEqual(want["tags"], []any{"квартал"}) || want["list"] != list {
			t.Fatalf("unexpected Rust fixture: %+v", want)
		}
		body, err := json.Marshal(input)
		if err != nil {
			t.Fatal(err)
		}
		r := httptest.NewRequest("POST", "/api/call", bytes.NewReader(body))
		r.AddCookie(cookies[0])
		r.Header.Set("X-Lists", "1")
		w := httptest.NewRecorder()
		goWeb.ServeHTTP(w, r)
		if w.Code != 200 {
			t.Fatalf("Go quickAdd: HTTP %d, want 200: %s", w.Code, w.Body.String())
		}
		var got map[string]any
		if err := json.NewDecoder(w.Body).Decode(&got); err != nil {
			t.Fatal(err)
		}
		if got["id"] == nil || got["id"] == want["id"] {
			t.Fatal("quickAdd must create a distinct task")
		}
		var first string
		if err := db.QueryRowContext(t.Context(), `SELECT id FROM tasks WHERE eff_list=? AND eff_parent IS NULL AND eff_deleted=0 ORDER BY pos,id LIMIT 1`, list).Scan(&first); err != nil || first != got["id"] {
			t.Fatalf("quickAdd must prepend to the list: %v", err)
		}
		delete(want, "id")
		delete(got, "id")
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("quickAdd JSON: Go %+v, Rust %+v", got, want)
		}
	})
	t.Run("quick-add-project-and-named-list", func(t *testing.T) {
		for _, input := range []map[string]any{
			{"op": "quickAdd", "scope": "project:" + project, "text": "报告 21.02.2098 !!! #工作 @Fixture"},
			{"op": "quickAdd", "scope": "inbox", "text": "Новый шаг @fIXTURE"},
			{"op": "quickAdd", "scope": "tag:тег", "text": "Version 1.2.3.4 @Missing_List"},
			{"op": "quickAdd", "scope": "project:" + future, "text": "Keep 12.05.2098 #literal"},
		} {
			want := callRust(input)
			body, err := json.Marshal(input)
			if err != nil {
				t.Fatal(err)
			}
			r := httptest.NewRequest("POST", "/api/call", bytes.NewReader(body))
			r.AddCookie(cookies[0])
			r.Header.Set("X-Lists", "1")
			w := httptest.NewRecorder()
			goWeb.ServeHTTP(w, r)
			var got map[string]any
			if err := json.NewDecoder(w.Body).Decode(&got); err != nil || w.Code != 200 {
				t.Fatalf("Go quickAdd %v: HTTP %d: %v (%v)", input, w.Code, got, err)
			}
			id, ok := got["id"].(string)
			if !ok || len(id) != 36 || id[14] != '7' || id == want["id"] {
				t.Fatal("quickAdd must assign a fresh UUIDv7")
			}
			delete(got, "id")
			delete(want, "id")
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("quickAdd JSON: Go %+v, Rust %+v", got, want)
			}
			r = httptest.NewRequest("POST", "/api/call", strings.NewReader(`{"op":"undo"}`))
			r.AddCookie(cookies[0])
			r.Header.Set("X-Lists", "1")
			w = httptest.NewRecorder()
			goWeb.ServeHTTP(w, r)
			var undone struct{ Changed int }
			if err := json.NewDecoder(w.Body).Decode(&undone); err != nil || w.Code != 200 || undone.Changed != 1 {
				t.Fatalf("quickAdd undo: HTTP %d, %+v, %v", w.Code, undone, err)
			}
			var deleted bool
			if err := db.QueryRowContext(t.Context(), `SELECT deleted FROM tasks WHERE id=?`, id).Scan(&deleted); err != nil || !deleted {
				t.Fatalf("quickAdd undo did not trash the task: %v", err)
			}
		}
	})
	t.Run("create-project-matches-rust", func(t *testing.T) {
		if _, err := db.ExecContext(t.Context(), `UPDATE lists SET default_priority=3,default_due=1 WHERE id=?`, list); err != nil {
			t.Fatal(err)
		}
		input := map[string]any{"op": "createProject", "scope": "list:" + list, "title": "  Новый проект  "}
		want := callRust(input)
		if want["list"] != list || want["project"] != true || want["title"] != "Новый проект" || want["due"] != nil || want["priority"] != float64(0) {
			t.Fatalf("unexpected Rust fixture: %+v", want)
		}
		body, err := json.Marshal(input)
		if err != nil {
			t.Fatal(err)
		}
		r := httptest.NewRequest("POST", "/api/call", bytes.NewReader(body))
		r.AddCookie(cookies[0])
		r.Header.Set("X-Lists", "1")
		w := httptest.NewRecorder()
		goWeb.ServeHTTP(w, r)
		if w.Code != 200 {
			t.Fatalf("Go createProject: HTTP %d, want 200: %s", w.Code, w.Body.String())
		}
		var got map[string]any
		if err := json.NewDecoder(w.Body).Decode(&got); err != nil {
			t.Fatal(err)
		}
		id, ok := got["id"].(string)
		if !ok || id == "" || id == want["id"] {
			t.Fatal("createProject must create a distinct task")
		}
		var last string
		if err := db.QueryRowContext(t.Context(), `SELECT id FROM tasks WHERE eff_list=? AND eff_parent IS NULL ORDER BY pos DESC,id DESC LIMIT 1`, list).Scan(&last); err != nil || last != id {
			t.Fatalf("new project must append to the list: %v", err)
		}
		delete(want, "id")
		delete(got, "id")
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("createProject JSON: Go %+v, Rust %+v", got, want)
		}
		r = httptest.NewRequest("POST", "/api/call", strings.NewReader(`{"op":"undo"}`))
		r.AddCookie(cookies[0])
		r.Header.Set("X-Lists", "1")
		w = httptest.NewRecorder()
		goWeb.ServeHTTP(w, r)
		var status struct{ Changed int }
		if err := json.NewDecoder(w.Body).Decode(&status); err != nil || w.Code != 200 || status.Changed != 1 {
			t.Fatalf("createProject undo: HTTP %d, %+v, %v", w.Code, status, err)
		}
		var trashed bool
		if err := db.QueryRowContext(t.Context(), `SELECT deleted FROM tasks WHERE id=?`, id).Scan(&trashed); err != nil || !trashed {
			t.Fatalf("createProject undo did not trash the project: %v", err)
		}
	})
	t.Run("set-project-protects-children", func(t *testing.T) {
		parent := callRust(map[string]any{"op": "quickAdd", "scope": "inbox", "text": "Project conversion fixture"})["id"]
		callGo := func(id any, value bool, status int) {
			t.Helper()
			body, err := json.Marshal(map[string]any{"op": "setProject", "id": id, "value": value})
			if err != nil {
				t.Fatal(err)
			}
			r := httptest.NewRequest("POST", "/api/call", bytes.NewReader(body))
			r.AddCookie(cookies[0])
			r.Header.Set("X-Lists", "1")
			w := httptest.NewRecorder()
			goWeb.ServeHTTP(w, r)
			if w.Code != status {
				t.Fatalf("Go setProject: HTTP %d, want %d: %s", w.Code, status, w.Body.String())
			}
		}
		callGo(parent, true, 200)
		task := callRust(map[string]any{"op": "quickAdd", "scope": "project:" + parent.(string), "text": "Dated task 13.09.2098"})
		if task["due"] != "2098-09-13" || task["parent"] != parent {
			t.Fatalf("Rust did not see the Go project: %+v", task)
		}
		callGo(task["id"], true, 400)
		callGo(parent, false, 400)
		callRust(map[string]any{"op": "delete", "id": task["id"]})
		callGo(parent, false, 400)
		undo := func(want int) {
			t.Helper()
			r := httptest.NewRequest("POST", "/api/call", strings.NewReader(`{"op":"undo"}`))
			r.AddCookie(cookies[0])
			r.Header.Set("X-Lists", "1")
			w := httptest.NewRecorder()
			goWeb.ServeHTTP(w, r)
			var status struct{ Changed int }
			if err := json.NewDecoder(w.Body).Decode(&status); err != nil || w.Code != 200 || status.Changed != want {
				t.Fatalf("setProject undo: HTTP %d, %+v, %v", w.Code, status, err)
			}
		}
		undo(0)
		var project bool
		if err := db.QueryRowContext(t.Context(), `SELECT project FROM tasks WHERE id=?`, parent).Scan(&project); err != nil || !project {
			t.Fatalf("setProject must preserve a project with tasks: %v", err)
		}
		empty := callRust(map[string]any{"op": "createProject", "title": "Empty project"})["id"]
		callGo(empty, false, 200)
		undo(1)
		if err := db.QueryRowContext(t.Context(), `SELECT project FROM tasks WHERE id=?`, empty).Scan(&project); err != nil || !project {
			t.Fatalf("undo must restore an empty project: %v", err)
		}
	})
	t.Run("move-to-list-preserves-subtree-and-undo", func(t *testing.T) {
		root := callRust(map[string]any{"op": "quickAdd", "scope": "inbox", "text": "Movable fixture"})["id"]
		child := callRust(map[string]any{"op": "addSubtask", "parent": root, "title": "Child fixture"})["id"]
		goCall := func(payload map[string]any, status int) *httptest.ResponseRecorder {
			t.Helper()
			body, err := json.Marshal(payload)
			if err != nil {
				t.Fatal(err)
			}
			r := httptest.NewRequest("POST", "/api/call", bytes.NewReader(body))
			r.AddCookie(cookies[0])
			r.Header.Set("X-Lists", "1")
			w := httptest.NewRecorder()
			goWeb.ServeHTTP(w, r)
			if w.Code != status {
				t.Fatalf("Go %s: HTTP %d, want %d: %s", payload["op"], w.Code, status, w.Body.String())
			}
			return w
		}
		goCall(map[string]any{"op": "moveToList", "id": root, "list": list}, 200)
		goCall(map[string]any{"op": "moveToList", "id": child, "list": "inbox"}, 400)
		readRust := func(want string) {
			t.Helper()
			r, err := http.NewRequestWithContext(ctx, "GET", base+"/api/task?id="+url.QueryEscape(root.(string)), nil)
			if err != nil {
				t.Fatal(err)
			}
			res, err := client.Do(r)
			if err != nil {
				t.Fatal(err)
			}
			defer res.Body.Close()
			var card struct {
				Task     map[string]any
				Subtasks []map[string]any
			}
			if err := json.NewDecoder(res.Body).Decode(&card); err != nil || res.StatusCode != 200 {
				t.Fatalf("Rust readback: HTTP %d: %v", res.StatusCode, err)
			}
			if card.Task["list"] != want || len(card.Subtasks) != 1 || card.Subtasks[0]["id"] != child || card.Subtasks[0]["list"] != want {
				t.Fatalf("Rust subtree after move: %+v", card)
			}
		}
		readRust(list)
		var undo struct{ Changed int }
		if err := json.NewDecoder(goCall(map[string]any{"op": "undo"}, 200).Body).Decode(&undo); err != nil || undo.Changed != 1 {
			t.Fatalf("Undo: %+v %v", undo, err)
		}
		readRust("inbox")
		former := callRust(map[string]any{"op": "createProject", "title": "Former project"})["id"].(string)
		moved := callRust(map[string]any{"op": "quickAdd", "scope": "project:" + former, "text": "Dated task 13.09.2098"})["id"]
		goCall(map[string]any{"op": "moveToList", "id": moved, "list": list}, 200)
		if err := json.NewDecoder(goCall(map[string]any{"op": "undo"}, 200).Body).Decode(&undo); err != nil || undo.Changed != 1 {
			t.Fatalf("Undo must restore the original project: %+v %v", undo, err)
		}
		var restored sql.NullString
		if err := db.QueryRowContext(t.Context(), `SELECT eff_parent FROM tasks WHERE id=?`, moved).Scan(&restored); err != nil || restored.String != former {
			t.Fatalf("Undo did not restore the original project: %v", err)
		}
		goCall(map[string]any{"op": "moveToList", "id": moved, "list": list}, 200)
		callRust(map[string]any{"op": "setProject", "id": former, "value": false})
		if err := json.NewDecoder(goCall(map[string]any{"op": "undo"}, 200).Body).Decode(&undo); err != nil || undo.Changed != 0 {
			t.Fatalf("Undo must not turn the moved task into a subtask: %+v %v", undo, err)
		}
		var stayed, due string
		if err := db.QueryRowContext(t.Context(), `SELECT eff_list,due,eff_parent FROM tasks WHERE id=?`, moved).Scan(&stayed, &due, &restored); err != nil || stayed != list || due != "2098-09-13" || restored.Valid {
			t.Fatalf("Rejected Undo must preserve the task's location and due date: %v", err)
		}
	})
	t.Run("move-to-project-preserves-full-task-and-undo", func(t *testing.T) {
		project := callRust(map[string]any{"op": "createProject", "scope": "list:" + list, "title": "Destination project"})["id"].(string)
		older := callRust(map[string]any{"op": "quickAdd", "scope": "project:" + project, "text": "Existing project task"})["id"]
		id := callRust(map[string]any{"op": "quickAdd", "scope": "inbox", "text": "Move me 13.09.2098 !! #тег"})["id"]
		parent := callRust(map[string]any{"op": "quickAdd", "scope": "inbox", "text": "Parent"})["id"]
		child := callRust(map[string]any{"op": "addSubtask", "parent": parent, "title": "Subtask"})["id"]
		goCall := func(payload map[string]any, status int) *httptest.ResponseRecorder {
			t.Helper()
			body, err := json.Marshal(payload)
			if err != nil {
				t.Fatal(err)
			}
			r := httptest.NewRequest("POST", "/api/call", bytes.NewReader(body))
			r.AddCookie(cookies[0])
			r.Header.Set("X-Lists", "1")
			w := httptest.NewRecorder()
			goWeb.ServeHTTP(w, r)
			if w.Code != status {
				t.Fatalf("Go %s: HTTP %d, want %d: %s", payload["op"], w.Code, status, w.Body.String())
			}
			return w
		}
		move := func(id, parent any, status int) {
			goCall(map[string]any{"op": "moveToProject", "id": id, "project": parent}, status)
		}
		move(id, project, 200)
		move(id, project, 200)
		move(parent, project, 400)
		move(child, project, 400)
		move(id, parent, 400)
		read := func(parent, list any) {
			t.Helper()
			r, err := http.NewRequestWithContext(ctx, "GET", base+"/api/task?id="+url.QueryEscape(id.(string)), nil)
			if err != nil {
				t.Fatal(err)
			}
			res, err := client.Do(r)
			if err != nil {
				t.Fatal(err)
			}
			defer res.Body.Close()
			var card struct{ Task map[string]any }
			if err := json.NewDecoder(res.Body).Decode(&card); err != nil || res.StatusCode != 200 {
				t.Fatalf("Rust readback: HTTP %d: %v", res.StatusCode, err)
			}
			if card.Task["list"] != list || card.Task["parent"] != parent || card.Task["due"] != "2098-09-13" || card.Task["priority"] != float64(2) || !reflect.DeepEqual(card.Task["tags"], []any{"тег"}) {
				t.Fatalf("Rust task after move: %+v", card.Task)
			}
		}
		read(project, list)
		var last string
		if err := db.QueryRowContext(t.Context(), `SELECT id FROM tasks WHERE eff_parent=? ORDER BY pos DESC,id DESC LIMIT 1`, project).Scan(&last); err != nil || last != id || last == older {
			t.Fatalf("Move must append to project: %v", err)
		}
		var undo struct{ Changed int }
		if err := json.NewDecoder(goCall(map[string]any{"op": "undo"}, 200).Body).Decode(&undo); err != nil || undo.Changed != 1 {
			t.Fatalf("Undo: %+v %v", undo, err)
		}
		read(nil, "inbox")
	})
	t.Run("move-today-persisted-order-and-undo", func(t *testing.T) {
		callRust(map[string]any{"op": "setTodaySort", "value": "manual"})
		callRust(map[string]any{"op": "moveTodayTasks", "group": "current", "ids": []string{later}})
		callGo := func(payload map[string]any, status int) *httptest.ResponseRecorder {
			t.Helper()
			body, err := json.Marshal(payload)
			if err != nil {
				t.Fatal(err)
			}
			r := httptest.NewRequest("POST", "/api/call", bytes.NewReader(body))
			r.AddCookie(cookies[0])
			r.Header.Set("X-Lists", "1")
			w := httptest.NewRecorder()
			goWeb.ServeHTTP(w, r)
			if w.Code != status {
				t.Fatalf("Go %s: HTTP %d, want %d: %s", payload["op"], w.Code, status, w.Body.String())
			}
			return w
		}
		read := func() []string {
			t.Helper()
			r, err := http.NewRequestWithContext(ctx, "GET", base+"/api/tasks?scope=today", nil)
			if err != nil {
				t.Fatal(err)
			}
			res, err := client.Do(r)
			if err != nil {
				t.Fatal(err)
			}
			defer res.Body.Close()
			var today []struct {
				ID    string
				Group string `json:"todayGroup"`
			}
			if err := json.NewDecoder(res.Body).Decode(&today); err != nil || res.StatusCode != 200 {
				t.Fatalf("Rust Today: HTTP %d: %v", res.StatusCode, err)
			}
			var ids []string
			for _, task := range today {
				if task.Group == "current" {
					ids = append(ids, task.ID)
				}
			}
			return ids
		}
		before := read()
		if len(before) < 2 || before[0] != later {
			t.Fatalf("Unexpected fixture order: %v", before)
		}
		callGo(map[string]any{"op": "moveTodayTasks", "group": "current", "ids": []string{inbox}}, 200)
		callGo(map[string]any{"op": "moveTodayTasks", "group": "current", "ids": []string{inbox}}, 200)
		if got := read(); len(got) != len(before) || got[0] != inbox {
			t.Fatalf("Rust did not read the new Today order: %v", got)
		}
		callGo(map[string]any{"op": "moveTodayTasks", "group": "current", "ids": []string{inbox}, "after": child}, 400)
		callGo(map[string]any{"op": "moveTodayTasks", "group": "current", "ids": []string{inbox, inbox}}, 400)
		var undo struct{ Changed int }
		if err := json.NewDecoder(callGo(map[string]any{"op": "undo"}, 200).Body).Decode(&undo); err != nil || undo.Changed != 1 {
			t.Fatalf("Undo: %+v %v", undo, err)
		}
		if got := read(); !reflect.DeepEqual(got, before) {
			t.Fatalf("Rust did not read the restored Today order: %v, want %v", got, before)
		}
		callRust(map[string]any{"op": "setTodaySort", "value": "due"})
		callGo(map[string]any{"op": "moveTodayTasks", "group": "current", "ids": []string{inbox}}, 400)
	})
	t.Run("set-today-sort-is-readable-by-rust", func(t *testing.T) {
		for _, tc := range []struct {
			mode, want string
			status     int
		}{
			{"start", "start", 200}, {"priority", "priority", 200}, {"manual", "manual", 200}, {"due", "due", 200},
			{"title", "due", 501}, {"unknown", "due", 400},
		} {
			body, err := json.Marshal(map[string]any{"op": "setTodaySort", "value": tc.mode})
			if err != nil {
				t.Fatal(err)
			}
			r := httptest.NewRequest("POST", "/api/call", bytes.NewReader(body))
			r.AddCookie(cookies[0])
			r.Header.Set("X-Lists", "1")
			w := httptest.NewRecorder()
			goWeb.ServeHTTP(w, r)
			if w.Code != tc.status {
				t.Fatalf("Go setTodaySort %s: HTTP %d, want %d: %s", tc.mode, w.Code, tc.status, w.Body.String())
			}
			request, err := http.NewRequestWithContext(ctx, "GET", base+"/api/overview", nil)
			if err != nil {
				t.Fatal(err)
			}
			response, err := client.Do(request)
			if err != nil {
				t.Fatal(err)
			}
			var data map[string]any
			err = json.NewDecoder(response.Body).Decode(&data)
			response.Body.Close()
			if err != nil || response.StatusCode != 200 || data["todaySort"] != tc.want {
				t.Fatalf("Rust todaySort=%v, want %v: %v", data["todaySort"], tc.want, err)
			}
		}
	})
	t.Run("create-list-matches-rust-and-appends", func(t *testing.T) {
		want := callRust(map[string]any{"op": "createList", "name": "  Новый список  "})
		r := httptest.NewRequest("POST", "/api/call", strings.NewReader(`{"op":"createList","name":"  Новый список  "}`))
		r.AddCookie(cookies[0])
		r.Header.Set("X-Lists", "1")
		w := httptest.NewRecorder()
		goWeb.ServeHTTP(w, r)
		if w.Code != 200 {
			t.Fatalf("Go createList: HTTP %d, want 200: %s", w.Code, w.Body.String())
		}
		var got map[string]any
		if err := json.NewDecoder(w.Body).Decode(&got); err != nil {
			t.Fatal(err)
		}
		id, ok := got["id"].(string)
		if !ok || len(id) != 36 || id[14] != '7' || id == want["id"] {
			t.Fatal("createList must create a distinct UUIDv7")
		}
		delete(want, "id")
		delete(got, "id")
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("Go list %+v, Rust %+v", got, want)
		}
		request, err := http.NewRequestWithContext(ctx, "GET", base+"/api/overview", nil)
		if err != nil {
			t.Fatal(err)
		}
		response, err := client.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		var data struct{ Lists []map[string]any }
		if err := json.NewDecoder(response.Body).Decode(&data); err != nil || response.StatusCode != 200 || len(data.Lists) == 0 || data.Lists[len(data.Lists)-1]["id"] != id {
			t.Fatalf("Rust did not read the appended Go list: %v", err)
		}
		var fields int
		if err := db.QueryRowContext(t.Context(), `SELECT count(*) FROM fields WHERE kind='list' AND id=? AND field IN ('name','pos') AND dirty=1`, id).Scan(&fields); err != nil || fields != 2 {
			t.Fatalf("new list needs two dirty registers, got %d: %v", fields, err)
		}
	})
	t.Run("create-list-rolls-back-on-projection-error", func(t *testing.T) {
		if _, err := db.ExecContext(t.Context(), `CREATE TRIGGER reject_list_pos BEFORE UPDATE OF pos ON lists
			BEGIN SELECT raise(ABORT,'fixture: reject list position'); END`); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			if _, err := db.ExecContext(ctx, `DROP TRIGGER reject_list_pos`); err != nil {
				t.Error(err)
			}
		})
		readCounts := func() [2]int {
			t.Helper()
			var counts [2]int
			if err := db.QueryRowContext(t.Context(), `SELECT (SELECT count(*) FROM lists),(SELECT count(*) FROM fields)`).Scan(&counts[0], &counts[1]); err != nil {
				t.Fatal(err)
			}
			return counts
		}
		before := readCounts()
		r := httptest.NewRequest("POST", "/api/call", strings.NewReader(`{"op":"createList","name":"Rollback fixture"}`))
		r.AddCookie(cookies[0])
		r.Header.Set("X-Lists", "1")
		w := httptest.NewRecorder()
		goWeb.ServeHTTP(w, r)
		if w.Code != 500 || readCounts() != before {
			t.Fatalf("failed position write must not leave the list or registers: HTTP %d", w.Code)
		}
	})
	t.Run("rename-list-is-readable-by-rust", func(t *testing.T) {
		id := callRust(map[string]any{"op": "createList", "name": "Old name"})["id"]
		for _, tc := range []struct {
			id     any
			name   string
			status int
		}{{id, "  Новый список  ", 200}, {id, "  ", 400}, {"missing-list", "Other", 404}} {
			body, err := json.Marshal(map[string]any{"op": "renameList", "id": tc.id, "value": tc.name})
			if err != nil {
				t.Fatal(err)
			}
			r := httptest.NewRequest("POST", "/api/call", bytes.NewReader(body))
			r.AddCookie(cookies[0])
			r.Header.Set("X-Lists", "1")
			w := httptest.NewRecorder()
			goWeb.ServeHTTP(w, r)
			if w.Code != tc.status {
				t.Fatalf("Go renameList: HTTP %d, want %d: %s", w.Code, tc.status, w.Body.String())
			}
		}
		request, err := http.NewRequestWithContext(ctx, "GET", base+"/api/overview", nil)
		if err != nil {
			t.Fatal(err)
		}
		response, err := client.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		var data struct{ Lists []map[string]any }
		if err := json.NewDecoder(response.Body).Decode(&data); err != nil || response.StatusCode != 200 {
			t.Fatalf("Rust overview: HTTP %d: %v", response.StatusCode, err)
		}
		for _, item := range data.Lists {
			if item["id"] == id && item["name"] == "Новый список" {
				return
			}
		}
		t.Fatal("Rust did not read the trimmed name written by Go")
	})
	t.Run("list-settings-are-readable-by-rust", func(t *testing.T) {
		id := callRust(map[string]any{"op": "createList", "name": "List settings fixture"})["id"]
		for _, tc := range []struct {
			op     string
			value  any
			status int
		}{
			{"setListColor", "#abc123", 200}, {"setListShowDone", true, 200},
			{"setListSort", "priority", 200}, {"setListSort", "title", 501},
		} {
			body, err := json.Marshal(map[string]any{"op": tc.op, "id": id, "value": tc.value})
			if err != nil {
				t.Fatal(err)
			}
			r := httptest.NewRequest("POST", "/api/call", bytes.NewReader(body))
			r.AddCookie(cookies[0])
			r.Header.Set("X-Lists", "1")
			w := httptest.NewRecorder()
			goWeb.ServeHTTP(w, r)
			if w.Code != tc.status {
				t.Fatalf("Go %s (%v): HTTP %d, want %d: %s", tc.op, tc.value, w.Code, tc.status, w.Body.String())
			}
		}
		request, err := http.NewRequestWithContext(ctx, "GET", base+"/api/overview", nil)
		if err != nil {
			t.Fatal(err)
		}
		res, err := client.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		var data struct{ Lists []map[string]any }
		if err := json.NewDecoder(res.Body).Decode(&data); err != nil || res.StatusCode != 200 {
			t.Fatalf("Rust overview: HTTP %d: %v", res.StatusCode, err)
		}
		for _, l := range data.Lists {
			if l["id"] == id && l["color"] == "#abc123" && l["showDone"] == true && l["sort"] == "priority" {
				return
			}
		}
		t.Fatal("Rust did not see the persisted list settings")
	})
	t.Run("delete-list-trashes-tree-and-rust-restores-to-inbox", func(t *testing.T) {
		id := callRust(map[string]any{"op": "createList", "name": "Delete fixture"})["id"].(string)
		root := callRust(map[string]any{"op": "quickAdd", "scope": "list:" + id, "text": "Task in deleted list"})["id"].(string)
		child := callRust(map[string]any{"op": "addSubtask", "parent": root, "title": "Child in deleted list"})["id"].(string)
		for _, tc := range []struct {
			id     string
			status int
		}{{id, 200}, {"inbox", 400}, {id, 404}} {
			body, err := json.Marshal(map[string]any{"op": "deleteList", "id": tc.id})
			if err != nil {
				t.Fatal(err)
			}
			r := httptest.NewRequest("POST", "/api/call", bytes.NewReader(body))
			r.AddCookie(cookies[0])
			r.Header.Set("X-Lists", "1")
			w := httptest.NewRecorder()
			goWeb.ServeHTTP(w, r)
			if w.Code != tc.status {
				t.Fatalf("Go deleteList: HTTP %d, want %d: %s", w.Code, tc.status, w.Body.String())
			}
		}
		var trashed bool
		if err := db.QueryRowContext(ctx, `SELECT deleted FROM lists WHERE id=?`, id).Scan(&trashed); err != nil || !trashed {
			t.Fatalf("list tombstone missing: %v", err)
		}
		checkTree := func(wantDeleted bool) {
			t.Helper()
			for _, task := range []string{root, child} {
				var gone bool
				var list string
				if err := db.QueryRowContext(ctx, `SELECT eff_deleted,eff_list FROM tasks WHERE id=?`, task).Scan(&gone, &list); err != nil || gone != wantDeleted || list != "inbox" {
					t.Fatalf("task %s: deleted=%v list=%q error=%v", task, gone, list, err)
				}
			}
		}
		checkTree(true)
		// Reopen the legacy writer so it seeds its clock from the Go tombstones.
		_, reopened := rustTaskServer(t, dir)
		callRustAt(t, reopened, map[string]any{"op": "restore", "id": root})
		checkTree(false)
		var unrelatedDeleted bool
		if err := db.QueryRowContext(ctx, `SELECT eff_deleted FROM tasks WHERE id=?`, inbox).Scan(&unrelatedDeleted); err != nil || unrelatedDeleted {
			t.Fatalf("deleting another list must leave Inbox tasks alone: %v", err)
		}
	})
	t.Run("delete-list-rolls-back-tombstones", func(t *testing.T) {
		id := callRust(map[string]any{"op": "createList", "name": "Delete rollback fixture"})["id"].(string)
		root := callRust(map[string]any{"op": "quickAdd", "scope": "list:" + id, "text": "Task stays put"})["id"].(string)
		if _, err := db.ExecContext(ctx, `CREATE TRIGGER reject_task_delete BEFORE UPDATE OF deleted ON tasks
			BEGIN SELECT raise(ABORT,'fixture: reject task deletion'); END`); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			if _, err := db.ExecContext(ctx, `DROP TRIGGER reject_task_delete`); err != nil {
				t.Error(err)
			}
		})
		body, err := json.Marshal(map[string]any{"op": "deleteList", "id": id})
		if err != nil {
			t.Fatal(err)
		}
		r := httptest.NewRequest("POST", "/api/call", bytes.NewReader(body))
		r.AddCookie(cookies[0])
		r.Header.Set("X-Lists", "1")
		w := httptest.NewRecorder()
		goWeb.ServeHTTP(w, r)
		if w.Code != 500 {
			t.Fatalf("failed deletion: HTTP %d, want 500", w.Code)
		}
		var listDeleted, taskDeleted bool
		var registers int
		if err := db.QueryRowContext(ctx, `SELECT (SELECT deleted FROM lists WHERE id=?1),
			(SELECT eff_deleted FROM tasks WHERE id=?2),
			(SELECT count(*) FROM fields WHERE field='deleted' AND ((kind='list' AND id=?1) OR (kind='task' AND id=?2)))`,
			id, root).Scan(&listDeleted, &taskDeleted, &registers); err != nil || listDeleted || taskDeleted || registers != 0 {
			t.Fatalf("rollback must preserve both projections and registers: %v", err)
		}
	})
	t.Run("keep-done-writes-legacy-compatible-values", func(t *testing.T) {
		for _, tc := range []struct {
			input, register, overview string
			status                    int
		}{
			{`5`, `"5s"`, `5`, 200}, {`60`, `1`, `60`, 200}, {`18446744073709551615`, `1440`, `86400`, 200},
			{`"day"`, `"day"`, `"day"`, 200}, {`null`, `"day"`, `"day"`, 400}, {`-1`, `"day"`, `"day"`, 400},
		} {
			r := httptest.NewRequest("POST", "/api/call", strings.NewReader(`{"op":"setKeepDone","value":`+tc.input+`}`))
			r.AddCookie(cookies[0])
			r.Header.Set("X-Lists", "1")
			w := httptest.NewRecorder()
			goWeb.ServeHTTP(w, r)
			if w.Code != tc.status {
				t.Fatalf("setKeepDone %s: HTTP %d, want %d: %s", tc.input, w.Code, tc.status, w.Body.String())
			}
			var stored string
			if err := db.QueryRowContext(ctx, `SELECT value FROM fields WHERE kind='settings' AND id='app' AND field='keep_done'`).Scan(&stored); err != nil || stored != tc.register {
				t.Fatalf("keep_done=%q want %s: %v", stored, tc.register, err)
			}
			request, err := http.NewRequestWithContext(ctx, "GET", base+"/api/overview", nil)
			if err != nil {
				t.Fatal(err)
			}
			res, err := client.Do(request)
			if err != nil {
				t.Fatal(err)
			}
			var data struct{ KeepDone json.RawMessage }
			err = json.NewDecoder(res.Body).Decode(&data)
			res.Body.Close()
			if err != nil || res.StatusCode != 200 || string(data.KeepDone) != tc.overview {
				t.Fatalf("Rust keepDone=%s want %s: %v", data.KeepDone, tc.overview, err)
			}
		}
	})
	t.Run("go-created-filter-selects-the-same-task-in-rust", func(t *testing.T) {
		name := "Filter write fixture"
		task := callRust(map[string]any{"op": "quickAdd", "scope": "inbox", "text": "Filter write sample #match_filter_write"})["id"]
		body, err := json.Marshal(map[string]any{"op": "createFilter", "name": name, "spec": map[string]any{"tags": []string{"match_filter_write"}}})
		if err != nil {
			t.Fatal(err)
		}
		r := httptest.NewRequest("POST", "/api/call", bytes.NewReader(body))
		r.AddCookie(cookies[0])
		r.Header.Set("X-Lists", "1")
		w := httptest.NewRecorder()
		goWeb.ServeHTTP(w, r)
		if w.Code != 200 {
			t.Fatalf("createFilter: HTTP %d, want 200: %s", w.Code, w.Body.String())
		}
		var saved struct{ ID string }
		if err := json.NewDecoder(w.Body).Decode(&saved); err != nil || saved.ID == "" {
			t.Fatalf("createFilter id: %+v %v", saved, err)
		}
		request, err := http.NewRequestWithContext(ctx, "GET", base+"/api/tasks?scope="+url.QueryEscape("filter:"+saved.ID), nil)
		if err != nil {
			t.Fatal(err)
		}
		res, err := client.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		var tasks []map[string]any
		if err := json.NewDecoder(res.Body).Decode(&tasks); err != nil || res.StatusCode != 200 || len(tasks) != 1 || tasks[0]["id"] != task {
			t.Fatalf("Rust filter: HTTP %d: %v %v", res.StatusCode, tasks, err)
		}
	})
	t.Run("update-filter-preserves-the-original-on-invalid-input", func(t *testing.T) {
		id := callRust(map[string]any{"op": "createFilter", "name": "Before", "spec": map[string]any{"status": "done"}})["id"].(string)
		for _, tc := range []struct {
			spec string
			code int
		}{
			{`{"status":"wont","due":{"kind":"next","days":3}}`, 200},
			{`{"status":"all","tags":[null]}`, 400}, {`{"due":{"kind":"next","days":4294967296}}`, 400}, {`null`, 400},
		} {
			body, err := json.Marshal(map[string]any{"op": "updateFilter", "id": id, "name": "  After  ", "spec": json.RawMessage(tc.spec)})
			if err != nil {
				t.Fatal(err)
			}
			r := httptest.NewRequest("POST", "/api/call", bytes.NewReader(body))
			r.AddCookie(cookies[0])
			r.Header.Set("X-Lists", "1")
			w := httptest.NewRecorder()
			goWeb.ServeHTTP(w, r)
			if w.Code != tc.code {
				t.Fatalf("updateFilter: HTTP %d, want %d: %s", w.Code, tc.code, w.Body.String())
			}
		}
		req, err := http.NewRequestWithContext(ctx, "GET", base+"/api/overview", nil)
		if err != nil {
			t.Fatal(err)
		}
		res, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		var overview struct {
			Filters []struct {
				ID, Name string
				Spec     struct {
					Status string
					Due    struct {
						Kind string
						Days int
					}
				}
			}
		}
		if err := json.NewDecoder(res.Body).Decode(&overview); err != nil || res.StatusCode != 200 {
			t.Fatalf("Rust overview: HTTP %d: %v", res.StatusCode, err)
		}
		for _, f := range overview.Filters {
			if f.ID == id && f.Name == "After" && f.Spec.Status == "wont" && f.Spec.Due.Kind == "next" && f.Spec.Due.Days == 3 {
				return
			}
		}
		t.Fatal("Rust did not read the updated filter")
	})
	t.Run("deleted-filter-is-gone-in-rust", func(t *testing.T) {
		id := callRust(map[string]any{"op": "createFilter", "name": "Delete filter fixture", "spec": map[string]any{}})["id"].(string)
		body, err := json.Marshal(map[string]any{"op": "deleteFilter", "id": id})
		if err != nil {
			t.Fatal(err)
		}
		r := httptest.NewRequest("POST", "/api/call", bytes.NewReader(body))
		r.AddCookie(cookies[0])
		r.Header.Set("X-Lists", "1")
		w := httptest.NewRecorder()
		goWeb.ServeHTTP(w, r)
		if w.Code != 200 {
			t.Fatalf("deleteFilter: HTTP %d, want 200: %s", w.Code, w.Body.String())
		}
		var deleted bool
		if err := db.QueryRowContext(ctx, `SELECT value='true' AND dirty=1 FROM fields WHERE kind='filter' AND id=? AND field='deleted'`, id).Scan(&deleted); err != nil || !deleted {
			t.Fatalf("filter tombstone missing: %v", err)
		}
		req, err := http.NewRequestWithContext(ctx, "GET", base+"/api/tasks?scope="+url.QueryEscape("filter:"+id), nil)
		if err != nil {
			t.Fatal(err)
		}
		res, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		if res.StatusCode != 404 {
			t.Fatalf("Rust sees deleted filter: HTTP %d", res.StatusCode)
		}
	})
	t.Run("empty-trash-persists-root-tombstones", func(t *testing.T) {
		root := callRust(map[string]any{"op": "quickAdd", "scope": "inbox", "text": "Disposable trash fixture"})["id"].(string)
		child := callRust(map[string]any{"op": "addSubtask", "parent": root, "title": "Inherited trash"})["id"].(string)
		callRust(map[string]any{"op": "delete", "id": root})
		other := callRust(map[string]any{"op": "quickAdd", "scope": "inbox", "text": "Second trash fixture"})["id"].(string)
		explicit := callRust(map[string]any{"op": "addSubtask", "parent": other, "title": "Explicit trash"})["id"].(string)
		callRust(map[string]any{"op": "delete", "id": explicit})
		var want int
		if err := db.QueryRowContext(ctx, `SELECT count(*) FROM tasks WHERE deleted=1 AND purged=0`).Scan(&want); err != nil || want == 0 {
			t.Fatalf("trash fixture not ready: %v", err)
		}
		call := func() *httptest.ResponseRecorder {
			r := httptest.NewRequest("POST", "/api/call", strings.NewReader(`{"op":"emptyTrash"}`))
			r.AddCookie(cookies[0])
			r.Header.Set("X-Lists", "1")
			w := httptest.NewRecorder()
			goWeb.ServeHTTP(w, r)
			return w
		}
		if want < 2 {
			t.Fatal("rollback fixture requires at least two trash roots")
		}
		if _, err := db.ExecContext(ctx, `CREATE TRIGGER refuse_second_purge BEFORE UPDATE OF purged ON tasks
			WHEN NEW.purged=1 AND EXISTS(SELECT 1 FROM tasks WHERE purged=1)
			BEGIN SELECT RAISE(ABORT,'purge refused'); END`); err != nil {
			t.Fatal(err)
		}
		if w := call(); w.Code != 500 {
			t.Fatalf("blocked purge: HTTP %d, want 500", w.Code)
		}
		var remaining, written int
		if err := db.QueryRowContext(ctx, `SELECT (SELECT count(*) FROM tasks WHERE deleted=1 AND purged=0),
			(SELECT count(*) FROM fields WHERE field='purged' AND dirty=1)`).Scan(&remaining, &written); err != nil || remaining != want || written != 0 {
			t.Fatalf("partial purge: remaining=%d, registers=%d: %v", remaining, written, err)
		}
		if _, err := db.ExecContext(ctx, `DROP TRIGGER refuse_second_purge`); err != nil {
			t.Fatal(err)
		}
		w := call()
		var got struct{ Removed int }
		if err := json.NewDecoder(w.Body).Decode(&got); err != nil || w.Code != 200 || got.Removed != want {
			t.Fatalf("emptyTrash: HTTP %d, removed %d want %d: %v", w.Code, got.Removed, want, err)
		}
		var rootPurged, childGone, dirty bool
		if err := db.QueryRowContext(ctx, `SELECT (SELECT purged FROM tasks WHERE id=?1), (SELECT eff_deleted FROM tasks WHERE id=?2),
			EXISTS(SELECT 1 FROM fields WHERE kind='task' AND id=?1 AND field='purged' AND value='true' AND dirty=1)`, root, child).Scan(&rootPurged, &childGone, &dirty); err != nil || !rootPurged || !childGone || !dirty {
			t.Fatalf("root tombstone or inherited deletion missing: %v", err)
		}
		req, err := http.NewRequestWithContext(ctx, "GET", base+"/api/tasks?scope=trash", nil)
		if err != nil {
			t.Fatal(err)
		}
		res, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		var trash []map[string]any
		if err := json.NewDecoder(res.Body).Decode(&trash); err != nil || res.StatusCode != 200 || len(trash) != 0 {
			t.Fatalf("Rust trash: HTTP %d, %v, %v", res.StatusCode, trash, err)
		}
	})
	t.Run("clear-completed-honors-exclusive-cutoff", func(t *testing.T) {
		root := callRust(map[string]any{"op": "quickAdd", "scope": "inbox", "text": "Disposable completed fixture"})["id"].(string)
		callRust(map[string]any{"op": "complete", "id": root})
		var day string
		if err := db.QueryRowContext(ctx, `SELECT substr(done,1,10) FROM tasks WHERE id=?`, root).Scan(&day); err != nil {
			t.Fatal(err)
		}
		for _, tc := range []struct {
			before any
			code   int
			purge  bool
		}{
			{"", 400, false}, {42, 400, false}, {"2098-02-30", 400, false}, {day, 200, false}, {"9999-12-31", 200, true},
		} {
			body, err := json.Marshal(map[string]any{"op": "clearCompleted", "before": tc.before})
			if err != nil {
				t.Fatal(err)
			}
			r := httptest.NewRequest("POST", "/api/call", bytes.NewReader(body))
			r.AddCookie(cookies[0])
			r.Header.Set("X-Lists", "1")
			w := httptest.NewRecorder()
			goWeb.ServeHTTP(w, r)
			if w.Code != tc.code {
				t.Fatalf("clearCompleted(%v): HTTP %d want %d: %s", tc.before, w.Code, tc.code, w.Body.String())
			}
			var gone, trash bool
			if err := db.QueryRowContext(ctx, `SELECT purged,deleted FROM tasks WHERE id=?`, root).Scan(&gone, &trash); err != nil || gone != tc.purge || trash {
				t.Fatalf("cutoff %v: purged=%v trash=%v: %v", tc.before, gone, trash, err)
			}
		}
		req, err := http.NewRequestWithContext(ctx, "GET", base+"/api/tasks?scope=completed", nil)
		if err != nil {
			t.Fatal(err)
		}
		res, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		var rows []map[string]any
		if err := json.NewDecoder(res.Body).Decode(&rows); err != nil || res.StatusCode != 200 || len(rows) != 0 {
			t.Fatalf("Rust completed: HTTP %d, %v, %v", res.StatusCode, rows, err)
		}
	})
	t.Run("overview-with-paused-sync", func(t *testing.T) {
		if _, err := db.ExecContext(t.Context(), `INSERT INTO meta(key,value) VALUES('sync',?)`, `{"kind":"folder","path":"fixture"}`); err != nil {
			t.Fatal(err)
		}
		r := httptest.NewRequest("GET", "/api/overview", nil)
		r.AddCookie(cookies[0])
		w := httptest.NewRecorder()
		goWeb.ServeHTTP(w, r)
		var reply struct {
			Sync struct {
				Configured bool
				Pending    int
			}
		}
		if err := json.NewDecoder(w.Body).Decode(&reply); w.Code != 200 || err != nil || reply.Sync.Configured || reply.Sync.Pending != 0 {
			t.Fatalf("Go overview with paused sync: HTTP %d, %+v (%v)", w.Code, reply, err)
		}
	})
}
