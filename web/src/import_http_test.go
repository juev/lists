package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"testing"
)

const importHTTPFixture = `{"format":"lists","version":1,"lists":[{"id":"original-list","name":"Imported list"}],"tasks":[{"id":"original-task","list":"original-list","title":"Проверка","attachments":[{"name":"skipped.txt"}]}]}`

func importHTTPRequest(path string, cookie *http.Cookie, body io.Reader) *http.Request {
	r := httptest.NewRequest(http.MethodPost, path, body)
	if cookie != nil {
		r.AddCookie(cookie)
	}
	r.Header.Set("X-Lists", "1")
	return r
}

func importHTTPServe(h http.Handler, r *http.Request) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

// I11: exercise the shell's raw-file request and report, then read the result
// through the authenticated API. The same input keeps the same record IDs.
func TestImportHTTPListsJSON(t *testing.T) {
	db, dir, _ := importDB(t, importOracle(t))
	h := webRoutes("test", db, dir, "fixture-only", true, fixtureLimits())
	cookie := tokenLogin(t, h)
	var want map[string]any
	if err := json.Unmarshal([]byte(`{"source":"Lists","lists":1,"tasks":1,"attachments":0,"notes":["A JSON export holds no attachment content: 1 attachment was not imported."]}`), &want); err != nil {
		t.Fatal(err)
	}
	var listID, taskID string
	for _, filename := range []string{"irrelevant.csv", "%E2%98%83.bin"} {
		r := importHTTPRequest("/api/import?name="+filename, cookie, strings.NewReader("\ufeff"+importHTTPFixture))
		r.Header.Set("Content-Type", "application/octet-stream")
		r.Header.Set("X-Lists-Zone", "180")
		w := importHTTPServe(h, r)
		if w.Code != http.StatusOK {
			t.Fatalf("import: HTTP %d %s", w.Code, w.Body.String())
		}
		var got map[string]any
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || !reflect.DeepEqual(got, want) {
			t.Fatalf("report: %s (%v)", w.Body.String(), err)
		}
		if w.Header().Get("Content-Type") != "application/json; charset=utf-8" || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("report headers: %v", w.Header())
		}

		overview := tokenAdmin(t, h, cookie, http.MethodGet, "/api/overview", "")
		var side struct{ Lists []struct{ ID, Name string } }
		if err := json.Unmarshal(overview.Body.Bytes(), &side); overview.Code != http.StatusOK || err != nil || len(side.Lists) != 2 {
			t.Fatalf("overview after import: HTTP %d %s (%v)", overview.Code, overview.Body.String(), err)
		}
		list := side.Lists[1]
		if list.ID == "" || list.ID == "original-list" || list.Name != "Imported list" || (listID != "" && listID != list.ID) {
			t.Fatalf("imported list: %+v, prior ID %q", list, listID)
		}
		listID = list.ID
		tasks := tokenAdmin(t, h, cookie, http.MethodGet, "/api/tasks?scope=list:"+listID, "")
		var rows []struct{ ID, Title string }
		if err := json.Unmarshal(tasks.Body.Bytes(), &rows); tasks.Code != http.StatusOK || err != nil || len(rows) != 1 {
			t.Fatalf("tasks after import: HTTP %d %s (%v)", tasks.Code, tasks.Body.String(), err)
		}
		row := rows[0]
		if row.ID == "" || row.ID == "original-task" || row.Title != "Проверка" || (taskID != "" && taskID != row.ID) {
			t.Fatalf("imported task: %+v, prior ID %q", row, taskID)
		}
		taskID = row.ID
	}
}

func requireImportHTTPError(t *testing.T, w *httptest.ResponseRecorder, status int, message string) {
	t.Helper()
	if w.Code != status {
		t.Fatalf("import: HTTP %d, want %d", w.Code, status)
	}
	want := string(importJSON(t, map[string]string{"error": message})) + "\n"
	if w.Body.String() != want {
		t.Fatalf("import response is not exactly %q", want)
	}
}

type importHTTPReadFunc func([]byte) (int, error)

func (f importHTTPReadFunc) Read(p []byte) (int, error) { return f(p) }

func TestImportHTTPRefusesBeforeReadingBody(t *testing.T) {
	db, dir, _ := importDB(t, importOracle(t))
	readSecret := "lists_" + strings.Repeat("r", 64)
	writeSecret := "lists_" + strings.Repeat("w", 64)
	writeTokenFixtureFile(t, dir,
		tokenFixture{id: "fixture-read", name: "reader", scope: "read", secret: readSecret, created: "2026-12-10T00:00"},
		tokenFixture{id: "fixture-write", name: "writer", scope: "write", secret: writeSecret, created: "2026-12-10T00:00"})
	h := webRoutes("test", db, dir, "fixture-only", true, fixtureLimits())
	cookie := tokenLogin(t, h)
	before := importState(t, db, true)
	for _, tc := range []struct {
		name   string
		change func(*http.Request)
		status int
		err    string
	}{
		{"no session", func(r *http.Request) { r.Header.Del("Cookie") }, 401, "login required"},
		{"no X-Lists", func(r *http.Request) { r.Header.Del("X-Lists") }, 400, "missing X-Lists header"},
		{"unknown bearer with cookie", func(r *http.Request) { r.Header.Set("Authorization", "Bearer fixture-unknown") }, 401, "unknown or revoked token"},
		{"read bearer", func(r *http.Request) { r.Header.Set("Authorization", "Bearer "+readSecret) }, 403, "this token may only read"},
		{"write bearer", func(r *http.Request) { r.Header.Set("Authorization", "Bearer "+writeSecret) }, 403, "this needs a session of the web interface"},
		{"GET", func(r *http.Request) { r.Method = http.MethodGet }, 404, "not found"},
		{"cross-origin preflight", func(r *http.Request) {
			r.Method = http.MethodOptions
			r.Header.Del("X-Lists")
			r.Header.Set("Origin", "https://fixture.invalid")
			r.Header.Set("Access-Control-Request-Method", "POST")
			r.Header.Set("Access-Control-Request-Headers", "x-lists")
		}, 404, "not found"},
		{"declared size", func(r *http.Request) { r.ContentLength = 64<<20 + 1 }, 413, "too large"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			body := importHTTPReadFunc(func([]byte) (int, error) {
				t.Error("route read a body that should have been refused first")
				return 0, io.ErrUnexpectedEOF
			})
			r := importHTTPRequest("/api/import", cookie, body)
			tc.change(r)
			w := importHTTPServe(h, r)
			requireImportHTTPError(t, w, tc.status, tc.err)
			if w.Header().Get("Access-Control-Allow-Origin") != "" {
				t.Fatal("import relaxed the origin boundary")
			}
			if got := importState(t, db, true); !reflect.DeepEqual(got, before) {
				t.Fatal("refused request changed the task store")
			}
		})
	}
}

func TestImportHTTPInvalidInputDoesNotWrite(t *testing.T) {
	db, dir, _ := importDB(t, importOracle(t))
	h := webRoutes("test", db, dir, "fixture-only", true, fixtureLimits())
	cookie := tokenLogin(t, h)
	before := importState(t, db, true)
	for _, tc := range []struct{ name, data, message string }{
		{"unsupported version", strings.Replace(importHTTPFixture, `"version":1`, `"version":2`, 1), "invalid: the export uses a newer Lists JSON version; update the app"},
		{"older version", strings.Replace(importHTTPFixture, `"version":1`, `"version":0`, 1), "invalid: not valid Lists JSON"},
		{"noninteger version", strings.Replace(importHTTPFixture, `"version":1`, `"version":1.0`, 1), "invalid: not valid Lists JSON"},
		{"Trello JSON", `{"name":"B","lists":[{"id":"l","name":"To do"}],"cards":[{"id":"c","name":"Example","idList":"l"}]}`, "invalid: unknown import format: expected Lists JSON"},
		{"invalid UTF-8", importHTTPFixture + "\xff", "invalid: the file is not UTF-8 text"},
		{"trailing input", importHTTPFixture + `{}`, "invalid: not valid Lists JSON"},
		{"CSV", "title,notes\nExample,Fixture\n", "invalid: not valid Lists JSON"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := importHTTPServe(h, importHTTPRequest("/api/import?name=Lists.json", cookie, strings.NewReader(tc.data)))
			if got := importState(t, db, true); !reflect.DeepEqual(got, before) {
				t.Fatal("invalid input changed the task store")
			}
			requireImportHTTPError(t, w, 400, tc.message)
		})
	}
}

func TestImportHTTPRejectsOversizedAndInterruptedStreams(t *testing.T) {
	db, dir, _ := importDB(t, importOracle(t))
	h := webRoutes("test", db, dir, "fixture-only", true, fixtureLimits())
	cookie := tokenLogin(t, h)
	before := importState(t, db, true)
	tail := &io.LimitedReader{R: importHTTPReadFunc(func(p []byte) (int, error) {
		for i := range p {
			p[i] = ' '
		}
		return len(p), nil
	}), N: 64<<20 + 1 - int64(len(importHTTPFixture))}
	r := importHTTPRequest("/api/import", cookie, io.MultiReader(strings.NewReader(importHTTPFixture), tail))
	r.ContentLength = -1
	requireImportHTTPError(t, importHTTPServe(h, r), 413, "too large")
	if tail.N != 0 || !reflect.DeepEqual(importState(t, db, true), before) {
		t.Fatal("stream cap did not refuse the extra byte without writing")
	}
	r = importHTTPRequest("/api/import", cookie, io.MultiReader(strings.NewReader(importHTTPFixture), importHTTPReadFunc(func([]byte) (int, error) {
		return 0, io.ErrUnexpectedEOF
	})))
	requireImportHTTPError(t, importHTTPServe(h, r), 400, "unreadable body")
	if !reflect.DeepEqual(importState(t, db, true), before) {
		t.Fatal("interrupted stream changed the task store")
	}
}

func TestImportHTTPRechecksSessionAfterBody(t *testing.T) {
	db, dir, _ := importDB(t, importOracle(t))
	h := webRoutes("test", db, dir, "fixture-only", true, fixtureLimits())
	cookie := tokenLogin(t, h)
	before := importState(t, db, true)
	gate := &gateReader{data: []byte(importHTTPFixture), started: make(chan struct{}), release: make(chan struct{})}
	release := sync.OnceFunc(func() { close(gate.release) })
	defer release()
	response := make(chan *httptest.ResponseRecorder, 1)
	go func() { response <- importHTTPServe(h, importHTTPRequest("/api/import", cookie, gate)) }()
	awaitSignal(t, gate.started, "import never began reading its body")

	logout := make(chan *httptest.ResponseRecorder, 1)
	go func() { logout <- importHTTPServe(h, importHTTPRequest("/api/logout", cookie, http.NoBody)) }()
	if w := awaitReply(t, logout, "logout blocked behind the import body"); w.Code != 200 {
		t.Fatalf("logout: HTTP %d %s", w.Code, w.Body.String())
	}
	release()
	requireImportHTTPError(t, awaitReply(t, response, "import did not finish after EOF"), 401, "login required")
	if !reflect.DeepEqual(importState(t, db, true), before) {
		t.Fatal("retired session changed the task store")
	}
}

func TestImportHTTPStorageFaultIsNotInputError(t *testing.T) {
	db, dir, _ := importDB(t, importOracle(t))
	h := webRoutes("test", db, dir, "fixture-only", true, fixtureLimits())
	cookie := tokenLogin(t, h)
	importSQL(t, db, `CREATE TRIGGER import_http_fault BEFORE INSERT ON tasks BEGIN SELECT RAISE(ABORT,'fixture storage detail'); END`)
	before := importState(t, db, true)
	w := importHTTPServe(h, importHTTPRequest("/api/import", cookie, strings.NewReader(importHTTPFixture)))
	requireImportHTTPError(t, w, 500, "could not import Lists JSON")
	if got := importState(t, importOpen(t, dir), true); !reflect.DeepEqual(got, before) {
		t.Fatal("storage error left partial import data")
	}
}

func TestImportHTTPEmptyNotesAndNoUndoEntry(t *testing.T) {
	db, dir, _ := importDB(t, importOracle(t))
	h := webRoutes("test", db, dir, "fixture-only", true, fixtureLimits())
	cookie := tokenLogin(t, h)
	body := strings.NewReader(`{"format":"lists","version":1,"tasks":[{"id":"fixture","title":"Keep imported"}]}`)
	w := importHTTPServe(h, importHTTPRequest("/api/import", cookie, body))
	if w.Code != 200 || strings.TrimSpace(w.Body.String()) != `{"source":"Lists","lists":0,"tasks":1,"attachments":0,"notes":[]}` {
		t.Fatalf("import with no notes: HTTP %d %s", w.Code, w.Body.String())
	}
	before := importState(t, db, true)
	w = tokenCall(t, h, cookie, "", `{"op":"undo"}`)
	if w.Code != 200 || strings.TrimSpace(w.Body.String()) != `{"changed":0}` || !reflect.DeepEqual(importState(t, db, true), before) {
		t.Fatalf("import must not add an undo entry: HTTP %d %s", w.Code, w.Body.String())
	}
}
