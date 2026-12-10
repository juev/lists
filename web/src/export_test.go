package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"testing"
	"time"
)

// exportFixture is one disposable Rust store with the rows R155 and R156 talk
// about: list settings, an archived list, tasks with dates, tags, notes, a
// repeat, nested tasks, completion and won't-do, a deleted task and list, a
// project, a saved filter and attachment metadata. The store is written by the
// baseline server, settings the web calls do not expose are set with SQL, and
// the oracle is then asked for its export before Go opens the same directory.
type exportFixture struct {
	dir        string
	home       string
	archive    string
	deleted    string
	parent     string
	subtask    string
	project    string
	filter     string
	unknown    string
	attachment string
	sniffed    string
}

func newExportFixture(t *testing.T) exportFixture {
	t.Helper()
	reader := os.Getenv("LISTS_RUST_READER")
	web := os.Getenv("LISTS_RUST_WEB")
	if reader == "" || web == "" {
		t.Skip("set LISTS_RUST_READER and LISTS_RUST_WEB to the baseline Rust binaries")
	}
	f := exportFixture{dir: t.TempDir(), unknown: "01999999-0000-7000-8000-000000000000"}
	out, err := exec.CommandContext(t.Context(), reader, f.dir, "add", "Inbox task").CombinedOutput()
	if err != nil {
		t.Fatalf("seed Inbox task: %v: %s", err, out)
	}

	process := startWebProcess(t, web, f.dir, nil)
	cookie := rustLogin(t, process.base)
	client := &http.Client{Transport: &http.Transport{Proxy: nil}}
	t.Cleanup(client.CloseIdleConnections)
	call := func(op string, fields map[string]any) map[string]any {
		t.Helper()
		if fields == nil {
			fields = map[string]any{}
		}
		fields["op"] = op
		body, err := json.Marshal(fields)
		if err != nil {
			t.Fatal(err)
		}
		req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, process.base+"/api/call", bytes.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		req.AddCookie(cookie)
		req.Header.Set("X-Lists", "1")
		res, err := client.Do(req)
		if err != nil {
			t.Fatalf("Rust call %s: %v", op, err)
		}
		defer res.Body.Close()
		data, _ := io.ReadAll(res.Body)
		if res.StatusCode != http.StatusOK {
			t.Fatalf("Rust call %s: HTTP %d %s", op, res.StatusCode, data)
		}
		var value map[string]any
		decoder := json.NewDecoder(bytes.NewReader(data))
		decoder.UseNumber()
		if err := decoder.Decode(&value); err != nil {
			t.Fatalf("Rust call %s reply: %v", op, err)
		}
		return value
	}

	f.home = textID(t, call("createList", map[string]any{"name": "Дом"}))
	call("setListColor", map[string]any{"id": f.home, "value": "#379417"})
	call("setListSort", map[string]any{"id": f.home, "value": "due"})
	call("setListShowDone", map[string]any{"id": f.home, "value": true})
	f.archive = textID(t, call("createList", map[string]any{"name": "Архив"}))
	call("setListColor", map[string]any{"id": f.archive, "value": "#ffffff"})
	f.deleted = textID(t, call("createList", map[string]any{"name": "Gone"}))
	call("deleteList", map[string]any{"id": f.deleted})

	f.parent = textID(t, call("quickAdd", map[string]any{"text": "Купить краску", "scope": "list:" + f.home}))
	call("setNotes", map[string]any{"id": f.parent, "value": "белая\nдве банки"})
	call("setStart", map[string]any{"id": f.parent, "value": "2026-10-06"})
	call("setDue", map[string]any{"id": f.parent, "value": "2026-10-07T18:30"})
	call("setRemind", map[string]any{"id": f.parent, "value": "2026-10-07T18:00"})
	call("setPriority", map[string]any{"id": f.parent, "value": 3})
	call("addTag", map[string]any{"id": f.parent, "value": "дом"})
	call("setRepeat", map[string]any{"id": f.parent, "value": map[string]any{
		"freq": "weekly", "interval": 2, "weekdays": []uint32{1, 4}, "from_done": false, "count": 5,
	}})
	f.subtask = textID(t, call("addSubtask", map[string]any{"parent": f.parent, "title": "кисть"}))
	call("complete", map[string]any{"id": f.subtask})
	call("addSubtask", map[string]any{"parent": f.parent, "title": "валик"})

	wont := textID(t, call("quickAdd", map[string]any{"text": "Обои", "scope": "list:" + f.home}))
	call("wontDo", map[string]any{"id": wont})
	done := textID(t, call("quickAdd", map[string]any{"text": "Готово", "scope": "list:" + f.home}))
	call("complete", map[string]any{"id": done})
	gone := textID(t, call("quickAdd", map[string]any{"text": "Удалить", "scope": "list:" + f.home}))
	call("delete", map[string]any{"id": gone})
	f.project = textID(t, call("createProject", map[string]any{"title": "Проект", "scope": "list:" + f.home}))
	call("addSubtask", map[string]any{"parent": f.project, "title": "Задача проекта"})
	call("quickAdd", map[string]any{"text": "В архиве", "scope": "list:" + f.archive})
	call("setKeepDone", map[string]any{"value": 60})
	f.filter = textID(t, call("createFilter", map[string]any{
		"name": "Urgent",
		"spec": map[string]any{
			"due":          map[string]any{"kind": "next", "days": 7},
			"list_ids":     []string{f.home},
			"tags":         []string{"дом"},
			"min_priority": "high",
			"status":       "open",
			"text":         "краска",
		},
	}))
	f.attachment = rustExportUpload(t, client, process.base, cookie, f.parent, "scan.pdf", []byte("%PDF-1.4\nfixture scan\n%%EOF\n"))
	// R85: a name that tells no type is helped by the bytes on the way out.
	f.sniffed = rustExportUpload(t, client, process.base, cookie, f.parent, "scan", []byte("%PDF-1.4\nfixture scan\n%%EOF\n"))
	if err := process.stop(); err != nil {
		t.Fatalf("stop the fixture server: %v", err)
	}

	// The web call surface does not expose icons, archived lists or list
	// defaults; set them as the app would, before either export is read.
	statements := []string{
		fmt.Sprintf("UPDATE lists SET icon='star.fill', default_priority=2, default_due=1 WHERE id='%s'", f.home),
		fmt.Sprintf("UPDATE lists SET archived=1, sort='priority', color='#00ff00', show_done=1 WHERE id='%s'", f.archive),
	}
	execStoreSQL(t, f.dir, statements...)
	return f
}

func rustLogin(t *testing.T, base string) *http.Cookie {
	t.Helper()
	client := &http.Client{Transport: &http.Transport{Proxy: nil}}
	defer client.CloseIdleConnections()
	res, err := client.Post(base+"/api/login", "application/json", strings.NewReader(`{"password":"fixture-only"}`))
	if err != nil {
		t.Fatalf("Rust login: %v", err)
	}
	defer res.Body.Close()
	cookies := res.Cookies()
	if res.StatusCode != http.StatusOK || len(cookies) != 1 {
		body, _ := io.ReadAll(res.Body)
		t.Fatalf("Rust login: HTTP %d, %d cookies: %s", res.StatusCode, len(cookies), body)
	}
	return cookies[0]
}

func rustExportUpload(t *testing.T, client *http.Client, base string, cookie *http.Cookie, task, name string, body []byte) string {
	t.Helper()
	req, err := http.NewRequestWithContext(t.Context(), http.MethodPost,
		base+"/api/upload?task="+url.QueryEscape(task)+"&name="+url.QueryEscape(name), bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.AddCookie(cookie)
	req.Header.Set("X-Lists", "1")
	res, err := client.Do(req)
	if err != nil {
		t.Fatalf("Rust upload: %v", err)
	}
	defer res.Body.Close()
	data, _ := io.ReadAll(res.Body)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("Rust upload: HTTP %d %s", res.StatusCode, data)
	}
	var file struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(data, &file); err != nil || file.ID == "" {
		t.Fatalf("Rust upload reply: %v %s", err, data)
	}
	return file.ID
}

func textID(t *testing.T, value map[string]any) string {
	t.Helper()
	id, _ := value["id"].(string)
	if id == "" {
		t.Fatalf("Rust reply has no id: %#v", value)
	}
	return id
}

type exportReply struct {
	status int
	header http.Header
	body   []byte
}

func rustExportReplies(t *testing.T, dir string, paths []string) []exportReply {
	t.Helper()
	process := startWebProcess(t, os.Getenv("LISTS_RUST_WEB"), dir, nil)
	cookie := rustLogin(t, process.base)
	client := &http.Client{Transport: &http.Transport{Proxy: nil}}
	defer client.CloseIdleConnections()
	replies := make([]exportReply, 0, len(paths)+1)
	for _, path := range paths {
		req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, process.base+"/api/export"+path, nil)
		if err != nil {
			t.Fatal(err)
		}
		req.AddCookie(cookie)
		replies = append(replies, doExport(t, client, req))
	}
	replies = append(replies, doExport(t, client, mustRequest(t, http.MethodGet, process.base+"/api/export", nil)))
	if err := process.stop(); err != nil {
		t.Fatalf("stop the oracle server: %v", err)
	}
	return replies
}

func goExportReplies(t *testing.T, dir string, paths []string) []exportReply {
	t.Helper()
	db, err := openExistingStore(t.Context(), dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	web := webRoutes("test", db, dir, "fixture-only", false, fixtureLimits())
	cookie := loginUploadWeb(t, web)
	replies := make([]exportReply, 0, len(paths)+1)
	for _, path := range paths {
		req := httptest.NewRequest(http.MethodGet, "/api/export"+path, nil)
		req.AddCookie(cookie)
		recorder := httptest.NewRecorder()
		web.ServeHTTP(recorder, req)
		replies = append(replies, exportReply{status: recorder.Code, header: recorder.Header(), body: recorder.Body.Bytes()})
	}
	recorder := httptest.NewRecorder()
	web.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/api/export", nil))
	replies = append(replies, exportReply{status: recorder.Code, header: recorder.Header(), body: recorder.Body.Bytes()})
	return replies
}

func doExport(t *testing.T, client *http.Client, req *http.Request) exportReply {
	t.Helper()
	res, err := client.Do(req)
	if err != nil {
		t.Fatalf("GET %s: %v", req.URL, err)
	}
	defer res.Body.Close()
	body, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatalf("GET %s: %v", req.URL, err)
	}
	return exportReply{status: res.StatusCode, header: res.Header, body: body}
}

func mustRequest(t *testing.T, method, url string, body io.Reader) *http.Request {
	t.Helper()
	req, err := http.NewRequestWithContext(t.Context(), method, url, body)
	if err != nil {
		t.Fatal(err)
	}
	return req
}

// exportCase is one request the two implementations must answer alike. A 404
// case is a missing list or a path that does not match the reference route.
type exportCase struct {
	path   string
	status int
	body   bool // the 200 ones are compared as exports, not as error replies
}

func TestR155ExportJSONMatchesRust(t *testing.T) {
	f := newExportFixture(t)
	cases := []exportCase{
		{path: "", status: http.StatusOK, body: true},
		{path: "?list=" + f.home, status: http.StatusOK, body: true},
		{path: "?list=" + f.archive, status: http.StatusOK, body: true},
		{path: "?list=%69nbox", status: http.StatusOK, body: true},
		{path: "?list=", status: http.StatusOK, body: true},
		{path: "?list", status: http.StatusOK, body: true},
		{path: "?list=" + f.home + "&list=" + f.archive, status: http.StatusOK, body: true},
		{path: "?list=" + f.unknown, status: http.StatusNotFound},
		{path: "?list=" + f.deleted, status: http.StatusNotFound},
		// %+6 is the byte 6: the reference decodes a signed hex pair.
		{path: "?list=%+69nbox", status: http.StatusNotFound},
		// The route is matched on the raw path, so an escaped spelling and a
		// trailing slash are not the export.
		{path: "%2F", status: http.StatusNotFound},
		{path: "/", status: http.StatusNotFound},
	}
	oracle := rustExportReplies(t, f.dir, exportPaths(cases))
	got := goExportReplies(t, f.dir, exportPaths(cases))
	if len(oracle) != len(cases)+1 || len(got) != len(cases)+1 {
		t.Fatalf("reply count: oracle %d, Go %d, want %d", len(oracle), len(got), len(cases)+1)
	}
	for i, c := range cases {
		path := c.path
		want := oracle[i]
		have := got[i]
		assertExportStatus(t, "oracle", path, want, c.status)
		assertExportStatus(t, "Go", path, have, c.status)
		if !c.body {
			if gotJSON, wantJSON := plainJSON(t, have.body, "Go"), plainJSON(t, want.body, "oracle"); !reflect.DeepEqual(gotJSON, wantJSON) {
				t.Errorf("404 body for %q differs\nGo:     %#v\noracle: %#v", path, gotJSON, wantJSON)
			}
			continue
		}
		assertExportHeaders(t, "oracle", path, want, ".json", "application/json")
		assertExportHeaders(t, "Go", path, have, ".json", "application/json")
		oracleJSON := normalizedJSON(t, want.body, "oracle")
		goJSON := normalizedJSON(t, have.body, "Go")
		if path == "" {
			assertMeaningfulExport(t, f, oracleJSON)
		}
		if !reflect.DeepEqual(goJSON, oracleJSON) {
			t.Errorf("JSON export for %q differs from Rust\nGo:     %#v\noracle: %#v", path, goJSON, oracleJSON)
		}
		if path == "?list="+f.home {
			if filters, _ := goJSON["filters"].([]any); len(filters) != 0 {
				t.Errorf("a list export carried %d filters, want none", len(filters))
			}
			if lists, _ := goJSON["lists"].([]any); len(lists) != 1 {
				t.Errorf("a list export carried %d lists, want one", len(lists))
			}
		}
	}
	assertExportStatus(t, "Go unauthenticated", "", got[len(cases)], http.StatusUnauthorized)
	assertExportStatus(t, "oracle unauthenticated", "", oracle[len(cases)], http.StatusUnauthorized)
}

func exportPaths(cases []exportCase) []string {
	paths := make([]string, len(cases))
	for i, c := range cases {
		paths[i] = c.path
	}
	return paths
}

func TestR156ExportMarkdownMatchesRust(t *testing.T) {
	f := newExportFixture(t)
	cases := []exportCase{
		{path: "?format=markdown", status: http.StatusOK, body: true},
		{path: "?format=markdown&list=" + f.home, status: http.StatusOK, body: true},
		{path: "?format=markdown&list=" + f.archive, status: http.StatusOK, body: true},
		{path: "?format=%6darkdown&list=%69nbox", status: http.StatusOK, body: true},
		{path: "?format=markdown&list=", status: http.StatusOK, body: true},
		// A missing list still writes the heading, and only it.
		{path: "?format=markdown&list=" + f.unknown, status: http.StatusOK, body: true},
		{path: "?format=markdown&list=" + f.deleted, status: http.StatusOK, body: true},
		{path: "/", status: http.StatusNotFound},
	}
	oracle := rustExportReplies(t, f.dir, exportPaths(cases))
	got := goExportReplies(t, f.dir, exportPaths(cases))
	for i, c := range cases {
		path := c.path
		want, have := oracle[i], got[i]
		assertExportStatus(t, "oracle", path, want, c.status)
		assertExportStatus(t, "Go", path, have, c.status)
		if !c.body {
			if gotJSON, wantJSON := plainJSON(t, have.body, "Go"), plainJSON(t, want.body, "oracle"); !reflect.DeepEqual(gotJSON, wantJSON) {
				t.Errorf("404 body for %q differs\nGo:     %#v\noracle: %#v", path, gotJSON, wantJSON)
			}
			continue
		}
		assertExportHeaders(t, "oracle", path, want, ".md", "text/markdown; charset=utf-8")
		assertExportHeaders(t, "Go", path, have, ".md", "text/markdown; charset=utf-8")
		wantRest, wantDate := markdownWithoutDate(t, want.body, "oracle")
		gotRest, gotDate := markdownWithoutDate(t, have.body, "Go")
		if wantDate == "" || gotDate == "" || wantDate != gotDate {
			t.Errorf("%q heading dates differ: oracle %q, Go %q", path, wantDate, gotDate)
		}
		missing := strings.HasSuffix(path, f.unknown) || strings.HasSuffix(path, f.deleted)
		if missing {
			if wantRest != "" {
				t.Fatalf("the missing-list Markdown export for %q has a body: %q", path, wantRest)
			}
		} else if !strings.Contains(wantRest, "\n## ") || len(wantRest) < 20 {
			t.Fatalf("oracle Markdown fixture for %q is empty: %q", path, wantRest)
		}
		if wantRest != gotRest {
			t.Errorf("Markdown export for %q differs from Rust\nGo:\n%s\noracle:\n%s", path, gotRest, wantRest)
		}
	}
	whole := string(oracle[0].body)
	for _, fragment := range []string{
		"## Inbox\n\n", "## Дом\n\n", "## Архив\n\n",
		"- [ ] Купить краску — start 2026-10-06 · due 2026-10-07 18:30 · reminder 2026-10-07 18:00 · every 2 weeks · high priority · #дом · 2 attachments\n",
		"  белая\n  две банки\n", "  - [x] кисть\n", "  - [ ] валик\n",
		"~~Обои~~ — won't do\n", "- [x] Готово\n", "В архиве\n",
	} {
		if !strings.Contains(whole, fragment) {
			t.Errorf("oracle Markdown lacks the fixture fragment %q", fragment)
		}
	}
	home := string(oracle[1].body)
	if strings.Contains(home, "## Inbox") || strings.Contains(home, "## Архив") || !strings.Contains(home, "## Дом") {
		t.Errorf("the one-list Markdown export has the wrong sections:\n%s", home)
	}
}

func assertExportStatus(t *testing.T, source, path string, reply exportReply, want int) {
	t.Helper()
	if reply.status != want {
		t.Errorf("%s %q: HTTP %d, want %d: %s", source, path, reply.status, want, reply.body)
	}
}

var exportFilename = regexp.MustCompile(`^attachment; filename="Lists-\d{4}-\d{2}-\d{2}\.(json|md)"$`)
var exportTimestamp = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$`)

func assertExportHeaders(t *testing.T, source, path string, reply exportReply, suffix, contentType string) {
	t.Helper()
	if got := reply.header.Get("Content-Type"); got != contentType {
		t.Errorf("%s %q Content-Type = %q, want %q", source, path, got, contentType)
	}
	if got := reply.header.Get("Cache-Control"); got != "no-store" {
		t.Errorf("%s %q Cache-Control = %q, want no-store", source, path, got)
	}
	if got := reply.header.Get("X-Content-Type-Options"); got != "nosniff" {
		t.Errorf("%s %q X-Content-Type-Options = %q", source, path, got)
	}
	if got := reply.header.Get("Referrer-Policy"); got != "no-referrer" {
		t.Errorf("%s %q Referrer-Policy = %q", source, path, got)
	}
	disposition := reply.header.Get("Content-Disposition")
	if !exportFilename.MatchString(disposition) || !strings.HasSuffix(disposition, suffix+`"`) {
		t.Errorf("%s %q Content-Disposition = %q, want a dated Lists file ending in %q", source, path, disposition, suffix)
	}
	if len(reply.body) == 0 {
		t.Errorf("%s %q export body is empty", source, path)
	}
}

func plainJSON(t *testing.T, body []byte, source string) map[string]any {
	t.Helper()
	var value map[string]any
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.UseNumber()
	if err := decoder.Decode(&value); err != nil {
		t.Fatalf("%s JSON: %v (%s)", source, err, body)
	}
	return value
}

func normalizedJSON(t *testing.T, body []byte, source string) map[string]any {
	t.Helper()
	var value map[string]any
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.UseNumber()
	if err := decoder.Decode(&value); err != nil {
		t.Fatalf("%s export JSON: %v (%s)", source, err, body)
	}
	exported, _ := value["exported"].(string)
	if !exportTimestamp.MatchString(exported) {
		t.Fatalf("%s export timestamp = %q, want YYYY-MM-DDTHH:MM", source, exported)
	}
	// Only the moment of the export differs between two sequential requests.
	value["exported"] = "timestamp"
	if value["format"] != "lists" || value["version"] != json.Number("1") {
		t.Fatalf("%s header = %#v, %#v; want lists/1", source, value["format"], value["version"])
	}
	return value
}

func assertMeaningfulExport(t *testing.T, f exportFixture, value map[string]any) {
	t.Helper()
	lists, _ := value["lists"].([]any)
	tasks, _ := value["tasks"].([]any)
	if len(lists) < 3 || len(tasks) < 8 {
		t.Fatalf("oracle fixture is too thin: %d lists, %d tasks", len(lists), len(tasks))
	}
	byID := map[string]map[string]any{}
	for _, row := range tasks {
		task, _ := row.(map[string]any)
		byID[fmt.Sprint(task["id"])] = task
	}
	parent, ok := byID[f.parent]
	if !ok {
		t.Fatalf("the nested parent task is missing from the export")
	}
	if parent["title"] != "Купить краску" || parent["notes"] != "белая\nдве банки" ||
		parent["start"] != "2026-10-06" || parent["due"] != "2026-10-07T18:30" ||
		parent["remind"] != "2026-10-07T18:00" || parent["priority"] != "high" {
		t.Fatalf("the parent task lost fields: %#v", parent)
	}
	if tags, _ := parent["tags"].([]any); len(tags) != 1 || tags[0] != "дом" {
		t.Fatalf("the parent tags = %#v", parent["tags"])
	}
	repeat, _ := parent["repeat"].(map[string]any)
	if repeat == nil || repeat["freq"] != "weekly" || repeat["interval"] != json.Number("2") ||
		repeat["count"] != json.Number("5") || repeat["from_done"] != false {
		t.Fatalf("the repeat rule = %#v", parent["repeat"])
	}
	weekdays, _ := repeat["weekdays"].([]any)
	if len(weekdays) != 2 || weekdays[0] != json.Number("1") || weekdays[1] != json.Number("4") {
		t.Fatalf("the repeat weekdays = %#v", repeat["weekdays"])
	}
	files, _ := parent["attachments"].([]any)
	if len(files) != 2 {
		t.Fatalf("the parent attachment metadata = %#v", parent["attachments"])
	}
	for _, row := range files {
		file, _ := row.(map[string]any)
		// The second upload came with the name "scan"; the export names the
		// type the bytes tell, as the reference does.
		if file["name"] != "scan.pdf" || file["mime"] != "application/pdf" || file["sha256"] == "" {
			t.Fatalf("the attachment metadata = %#v", file)
		}
		if size, ok := file["size"].(json.Number); !ok || size == "0" {
			t.Fatalf("the attachment size = %#v", file["size"])
		}
	}
	children := 0
	for _, task := range byID {
		if task["parent"] == f.parent {
			children++
		}
	}
	if children != 2 {
		t.Fatalf("the parent has %d exported subtasks, want 2", children)
	}
	if child, ok := byID[f.subtask]; !ok || child["done"] == nil {
		t.Fatalf("the completed subtask is missing or open: %#v", child)
	}
	if project, ok := byID[f.project]; !ok || project["project"] != true {
		t.Fatalf("the project is missing or not marked: %#v", project)
	}
	projectChildren := 0
	for _, task := range byID {
		if task["parent"] == f.project {
			projectChildren++
		}
	}
	if projectChildren != 1 {
		t.Fatalf("the project has %d exported tasks, want 1", projectChildren)
	}
	foundWont, foundDone := false, false
	for _, task := range tasks {
		row := task.(map[string]any)
		switch row["title"] {
		case "Обои":
			foundWont = row["wontDo"] == true && row["done"] != nil
		case "Готово":
			foundDone = row["done"] != nil
		}
	}
	if !foundWont || !foundDone {
		t.Fatalf("completion fixture: wont=%t done=%t", foundWont, foundDone)
	}
	if _, ok := byID[f.attachment]; ok {
		t.Fatalf("an attachment id was exported as a task")
	}
	for _, task := range tasks {
		if task.(map[string]any)["title"] == "Удалить" {
			t.Fatalf("a deleted task was exported")
		}
	}
	filters, _ := value["filters"].([]any)
	if len(filters) != 1 {
		t.Fatalf("filters = %#v, want one", value["filters"])
	}
	filter, _ := filters[0].(map[string]any)
	spec, _ := filter["spec"].(map[string]any)
	if filter["name"] != "Urgent" || spec["min_priority"] != "high" || spec["status"] != "open" || spec["text"] != "краска" {
		t.Fatalf("the saved filter = %#v", filter)
	}
	homeFound, archiveFound, goneFound := false, false, false
	for _, row := range lists {
		list, _ := row.(map[string]any)
		switch list["id"] {
		case f.home:
			homeFound = true
			if list["sort"] != "due" || list["color"] != "#379417" || list["showDone"] != true ||
				list["defaultPriority"] != "medium" || list["defaultDueToday"] != true || list["icon"] != "star.fill" {
				t.Fatalf("the Home list settings = %#v", list)
			}
		case f.archive:
			archiveFound = true
			if list["archived"] != true || list["sort"] != "priority" || list["showDone"] != true ||
				list["color"] != "#00ff00" || list["defaultDueToday"] != false {
				t.Fatalf("the archived list settings = %#v", list)
			}
		case f.deleted:
			goneFound = true
		}
	}
	if !homeFound || !archiveFound || goneFound {
		t.Fatalf("list visibility: home=%t archive=%t deleted=%t", homeFound, archiveFound, goneFound)
	}
}

func markdownWithoutDate(t *testing.T, body []byte, source string) (string, string) {
	t.Helper()
	text := string(body)
	line, rest, ok := strings.Cut(text, "\n")
	if !ok {
		t.Fatalf("%s Markdown has no body: %q", source, text)
	}
	prefix := "# Lists, "
	if !strings.HasPrefix(line, prefix) {
		t.Fatalf("%s Markdown heading = %q", source, line)
	}
	date := strings.TrimPrefix(line, prefix)
	if !regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`).MatchString(date) {
		t.Fatalf("%s Markdown heading date = %q", source, date)
	}
	return rest, date
}

// exportSeedStore makes one disposable store with the reader, so the schema is
// the reference's. The local tests change it directly, as an earlier writer
// would, instead of going through the call surface.
func exportSeedStore(t *testing.T) string {
	t.Helper()
	reader := os.Getenv("LISTS_RUST_READER")
	if reader == "" {
		t.Skip("set LISTS_RUST_READER to the baseline lists example")
	}
	dir := t.TempDir()
	if out, err := exec.CommandContext(t.Context(), reader, dir, "add", "seed task").CombinedOutput(); err != nil {
		t.Fatalf("seed export store: %v: %s", err, out)
	}
	return dir
}

func exportWeb(t *testing.T, dir string) (http.Handler, *http.Cookie) {
	t.Helper()
	db, err := openExistingStore(t.Context(), dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	web := webRoutes("test", db, dir, "fixture-only", false, fixtureLimits())
	return web, loginUploadWeb(t, web)
}

func exportFetch(t *testing.T, web http.Handler, cookie *http.Cookie, target string, header http.Header) exportReply {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, target, nil)
	req.AddCookie(cookie)
	for key, values := range header {
		for _, value := range values {
			req.Header.Add(key, value)
		}
	}
	recorder := httptest.NewRecorder()
	web.ServeHTTP(recorder, req)
	return exportReply{status: recorder.Code, header: recorder.Header(), body: recorder.Body.Bytes()}
}

func exportStoreValue(t *testing.T, dir, query string) string {
	t.Helper()
	db, err := openExistingStore(t.Context(), dir)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var value string
	if err := db.QueryRowContext(t.Context(), query).Scan(&value); err != nil {
		t.Fatal(err)
	}
	return value
}

// exportBlob writes one attachment blob and returns the digest naming it.
func exportBlob(t *testing.T, dir, body string) string {
	t.Helper()
	sum := sha256.Sum256([]byte(body))
	digest := hex.EncodeToString(sum[:])
	if err := os.MkdirAll(filepath.Join(dir, "blobs"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "blobs", digest), []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	return digest
}

func exportDirDigest(t *testing.T, dir string) map[string]string {
	t.Helper()
	files := map[string]string{}
	err := filepath.WalkDir(dir, func(path string, entry os.DirEntry, err error) error {
		if err != nil || !entry.Type().IsRegular() {
			return err
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		sum := sha256.Sum256(data)
		rel, err := filepath.Rel(dir, path)
		if err != nil {
			return err
		}
		files[rel] = hex.EncodeToString(sum[:])
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return files
}

// exportTaskJSON finds one task of an export reply by id.
func exportTaskJSON(t *testing.T, reply exportReply, id string) map[string]any {
	t.Helper()
	value := plainJSON(t, reply.body, "Go")
	tasks, _ := value["tasks"].([]any)
	for _, row := range tasks {
		task, _ := row.(map[string]any)
		if task["id"] == id {
			return task
		}
	}
	t.Fatalf("task %s is not in the export", id)
	return nil
}

func TestExportQueryValueMatchesTheReferenceDecoder(t *testing.T) {
	for _, c := range []struct{ query, name, want string }{
		{"", "list", ""},
		{"list", "list", ""},
		{"list=", "list", ""},
		{"list=a+b", "list", "a b"},
		{"list=a%20b", "list", "a b"},
		{"list=%69nbox", "list", "inbox"},
		// u8::from_str_radix takes a leading +, so %+6 is the byte 6.
		{"list=%+69nbox", "list", "\x069nbox"},
		{"list=%zz", "list", "%zz"},
		{"list=%2", "list", "%2"},
		{"list=%e2%82", "list", "\uFFFD"},
		{"list=%ff%ff", "list", "\uFFFD\uFFFD"},
		{"list=%e2%82%ac", "list", "€"},
		{"list=a=b", "list", "a=b"},
		{"list=one&list=two", "list", "one"},
		{"LIST=one", "list", ""},
		{"format=markdown", "list", ""},
	} {
		if got := exportQueryValue(c.query, c.name); got != c.want {
			t.Errorf("exportQueryValue(%q, %q) = %q, want %q", c.query, c.name, got, c.want)
		}
	}
}

// TestExportClocksCrossADayBoundary fixes the two dates the reference keeps
// apart: the body follows the browser's zone, the file name the server's date.
func TestExportClocksCrossADayBoundary(t *testing.T) {
	cases := []struct {
		at      time.Time
		zone    string
		body    string
		fileDay string
	}{
		// The browser is a day behind the server's date.
		{time.Date(2026, 12, 10, 9, 0, 0, 0, time.UTC), "-720", "2026-12-09T21:00", "Lists-2026-12-10"},
		// And a day ahead of it.
		{time.Date(2026, 12, 10, 20, 0, 0, 0, time.UTC), "840", "2026-12-11T10:00", "Lists-2026-12-10"},
		// No zone, or one out of the accepted range, is the server's own.
		{time.Date(2026, 12, 10, 9, 0, 0, 0, time.UTC), "", "2026-12-10T09:00", "Lists-2026-12-10"},
		{time.Date(2026, 12, 10, 9, 0, 0, 0, time.UTC), "9000", "2026-12-10T09:00", "Lists-2026-12-10"},
	}
	for _, c := range cases {
		req := httptest.NewRequest(http.MethodGet, "/api/export", nil)
		if c.zone != "" {
			req.Header.Set("X-Lists-Zone", c.zone)
		}
		body, name := exportClocks(req, c.at)
		if got := body.Format("2006-01-02T15:04"); got != c.body {
			t.Errorf("zone %q body timestamp = %q, want %q", c.zone, got, c.body)
		}
		if name != c.fileDay {
			t.Errorf("zone %q file name = %q, want %q", c.zone, name, c.fileDay)
		}
	}
}

func TestExportRouteMatchesTheRawPath(t *testing.T) {
	web := webRoutes("test", nil, t.TempDir(), "fixture-only", false, fixtureLimits())
	cookie := loginUploadWeb(t, web)
	for _, c := range []struct {
		target  string
		status  int
		message string
	}{
		{"/api/export", http.StatusServiceUnavailable, "task store unavailable"},
		{"/api/export?list=inbox", http.StatusServiceUnavailable, "task store unavailable"},
		// The reference matches the raw path, so these are the 404 at the end
		// of the route, not the export.
		{"/api/expor%74", http.StatusNotFound, "not found"},
		{"/api/export%2F", http.StatusNotFound, "not found"},
		{"/api/export/", http.StatusNotFound, "not found"},
	} {
		reply := exportFetch(t, web, cookie, c.target, nil)
		if reply.status != c.status {
			t.Errorf("GET %s: HTTP %d, want %d: %s", c.target, reply.status, c.status, reply.body)
			continue
		}
		if c.status == http.StatusNotFound {
			if got := plainJSON(t, reply.body, "Go")["error"]; got != c.message {
				t.Errorf("GET %s: error = %q, want %q", c.target, got, c.message)
			}
		}
	}
	// Only GET is the export; the reference answers every other method with the
	// same 404 as a path it has no route for.
	for _, method := range []string{http.MethodHead, http.MethodPost} {
		req := httptest.NewRequest(method, "/api/export", nil)
		req.AddCookie(cookie)
		req.Header.Set("X-Lists", "1")
		recorder := httptest.NewRecorder()
		web.ServeHTTP(recorder, req)
		if recorder.Code != http.StatusNotFound {
			t.Errorf("%s /api/export: HTTP %d, want 404", method, recorder.Code)
		}
	}
}

// TestExportJSONMissingListReadsNoTask breaks the task table in a copy: Go's
// error ordering must still answer the missing list with 404, because it
// refuses that list before a task read. This pins Go's ordering only; the
// reference was not run against a store whose task table is gone, so it is not
// an observation of how Rust orders errors in a damaged schema.
func TestExportJSONMissingListReadsNoTask(t *testing.T) {
	dir := exportSeedStore(t)
	missing := "01999999-0000-7000-8000-000000000000"
	broken := copyFixture(t, dir)
	execStoreSQL(t, broken, "ALTER TABLE tasks RENAME TO tasks_hidden")
	web, cookie := exportWeb(t, broken)
	reply := exportFetch(t, web, cookie, "/api/export?list="+missing, nil)
	if reply.status != http.StatusNotFound {
		t.Fatalf("missing list on a store without tasks: HTTP %d, want 404: %s", reply.status, reply.body)
	}
	if got := plainJSON(t, reply.body, "Go")["error"]; got != "not found: list "+missing {
		t.Errorf("missing list error = %q", got)
	}
	if whole := exportFetch(t, web, cookie, "/api/export", nil); whole.status != http.StatusInternalServerError {
		t.Errorf("whole export of a store without tasks: HTTP %d, want 500", whole.status)
	}
}

// TestExportMarkdownReadsNoFiltersOrAttachmentMetadata drops each read the
// Markdown export must not make; only the JSON one loses its 200.
func TestExportMarkdownReadsNoFiltersOrAttachmentMetadata(t *testing.T) {
	dir := exportSeedStore(t)
	task := exportStoreValue(t, dir, "SELECT id FROM tasks LIMIT 1")
	body := "%PDF-1.4\nscan\n%%EOF\n"
	digest := exportBlob(t, dir, body)
	execStoreSQL(t, dir,
		"INSERT INTO attachments(id,task_id,name,mime,size,sha256) VALUES('a1','"+task+"','scan','application/octet-stream',"+
			fmt.Sprint(len(body))+",'"+digest+"')",
		"INSERT INTO filters(id,name,spec,pos) VALUES('f1','F','{}','a1')")

	withoutFilters := copyFixture(t, dir)
	execStoreSQL(t, withoutFilters, "DROP TABLE filters")
	withoutMetadata := copyFixture(t, dir)
	execStoreSQL(t, withoutMetadata, "ALTER TABLE attachments DROP COLUMN sha256")

	for name, broken := range map[string]string{"filters": withoutFilters, "attachment metadata": withoutMetadata} {
		web, cookie := exportWeb(t, broken)
		markdown := exportFetch(t, web, cookie, "/api/export?format=markdown", nil)
		if markdown.status != http.StatusOK {
			t.Fatalf("Markdown export without %s: HTTP %d: %s", name, markdown.status, markdown.body)
		}
		text := string(markdown.body)
		if !strings.Contains(text, "seed task") || !strings.Contains(text, "1 attachment") {
			t.Fatalf("Markdown export without %s lost the task or its count:\n%s", name, text)
		}
		if jsonReply := exportFetch(t, web, cookie, "/api/export", nil); jsonReply.status != http.StatusInternalServerError {
			t.Errorf("JSON export without %s: HTTP %d, want 500", name, jsonReply.status)
		}
	}
	web, cookie := exportWeb(t, dir)
	jsonReply := exportFetch(t, web, cookie, "/api/export", nil)
	files, _ := exportTaskJSON(t, jsonReply, task)["attachments"].([]any)
	if len(files) != 1 {
		t.Fatalf("the intact store exported %d attachments, want one", len(files))
	}
}

// TestExportJSONSniffsUnknownAttachmentType reads the metadata the way the
// reference does: a name that tells no type is helped by the blob, and the
// extension is added only when the name has none.
func TestExportJSONSniffsUnknownAttachmentType(t *testing.T) {
	dir := exportSeedStore(t)
	task := exportStoreValue(t, dir, "SELECT id FROM tasks LIMIT 1")
	body := "%PDF-1.4\nscan\n%%EOF\n"
	digest := exportBlob(t, dir, body)
	size := fmt.Sprint(len(body))
	execStoreSQL(t, dir,
		"INSERT INTO attachments(id,task_id,name,mime,size,sha256) VALUES('a1','"+task+"','scan','application/octet-stream',"+size+",'"+digest+"')",
		"INSERT INTO attachments(id,task_id,name,mime,size,sha256) VALUES('a2','"+task+"','scan.bin','application/octet-stream',"+size+",'"+digest+"')",
		"INSERT INTO attachments(id,task_id,name,mime,size,sha256) VALUES('a3','"+task+"','scan.GİF','application/octet-stream',"+size+",'"+digest+"')",
		"INSERT INTO attachments(id,task_id,name,mime,size,sha256) VALUES('a4','"+task+"','scan.GIF','image/gif',"+size+",'"+digest+"')")
	web, cookie := exportWeb(t, dir)
	reply := exportFetch(t, web, cookie, "/api/export", nil)
	if reply.status != http.StatusOK {
		t.Fatalf("export: HTTP %d: %s", reply.status, reply.body)
	}
	files, _ := exportTaskJSON(t, reply, task)["attachments"].([]any)
	if len(files) != 4 {
		t.Fatalf("attachments = %#v, want four", files)
	}
	// The fold is ASCII-only, as the reference's to_ascii_lowercase: GİF is
	// not a gif extension, so the PDF bytes decide; GIF is and keeps image/gif.
	for i, want := range []struct{ name, mime string }{
		{"scan.pdf", "application/pdf"},
		{"scan.bin", "application/pdf"},
		{"scan.GİF", "application/pdf"},
		{"scan.GIF", "image/gif"},
	} {
		file, _ := files[i].(map[string]any)
		if file["name"] != want.name || file["mime"] != want.mime || file["sha256"] != digest {
			t.Errorf("attachment %d = %#v, want %s/%s/%s", i, file, want.name, want.mime, digest)
		}
	}
}

// TestExportJSONReadsStoredRepeatsStrictly covers the stored rules serde
// refuses: a null in a field that has a value, a missing interval, and an
// unknown frequency all leave the task without a repeat.
func TestExportJSONReadsStoredRepeatsStrictly(t *testing.T) {
	dir := exportSeedStore(t)
	task := exportStoreValue(t, dir, "SELECT id FROM tasks LIMIT 1")
	web, cookie := exportWeb(t, dir)
	set := func(rule string) any {
		t.Helper()
		execStoreSQL(t, dir, "UPDATE tasks SET repeat='"+rule+"' WHERE id='"+task+"'")
		reply := exportFetch(t, web, cookie, "/api/export", nil)
		if reply.status != http.StatusOK {
			t.Fatalf("export with repeat %s: HTTP %d: %s", rule, reply.status, reply.body)
		}
		return exportTaskJSON(t, reply, task)["repeat"]
	}
	for _, rule := range []string{
		`{"freq":"weekly","interval":2,"from_done":null}`,
		`{"freq":"weekly","interval":2,"weekdays":null}`,
		`{"freq":"weekly","interval":2,"weekdays":[null]}`,
		`{"freq":"daily"}`,
		`{"freq":"sometimes","interval":2}`,
	} {
		if got := set(rule); got != nil {
			t.Errorf("stored repeat %s exported as %#v, want none", rule, got)
		}
	}
	repeat, _ := set(`{"freq":"weekly","interval":2,"weekdays":[1,4],"count":5}`).(map[string]any)
	if repeat == nil || repeat["freq"] != "weekly" || repeat["interval"] != json.Number("2") ||
		repeat["count"] != json.Number("5") || repeat["from_done"] != false {
		t.Fatalf("a valid stored repeat exported as %#v", repeat)
	}
	markdown := func(rule string) string {
		t.Helper()
		execStoreSQL(t, dir, "UPDATE tasks SET repeat='"+rule+"' WHERE id='"+task+"'")
		reply := exportFetch(t, web, cookie, "/api/export?format=markdown", nil)
		if reply.status != http.StatusOK {
			t.Fatalf("Markdown export with repeat %s: HTTP %d: %s", rule, reply.status, reply.body)
		}
		for _, line := range strings.Split(string(reply.body), "\n") {
			if strings.Contains(line, "seed task") {
				return line
			}
		}
		t.Fatalf("Markdown export with repeat %s lost the task:\n%s", rule, reply.body)
		return ""
	}
	if line := markdown(`{"freq":"weekly","interval":2,"weekdays":[1,4]}`); !strings.Contains(line, "every 2 weeks") {
		t.Errorf("a valid repeat rendered as %q, want every 2 weeks", line)
	}
	if line := markdown(`{"freq":"weekly","interval":2,"weekdays":[null]}`); strings.Contains(line, "every") {
		t.Errorf("a repeat with a null weekday rendered as %q, want no repeat", line)
	}
}

// TestExportJSONReadsStoredFiltersStrictly covers the stored specs serde
// refuses: due without a kind resets the whole spec, and null is not a value.
func TestExportJSONReadsStoredFiltersStrictly(t *testing.T) {
	dir := exportSeedStore(t)
	execStoreSQL(t, dir,
		`INSERT INTO filters(id,name,spec,pos) VALUES('f1','Defaulted','{"due":{},"tags":["дом"],"text":"краска"}','a1')`,
		`INSERT INTO filters(id,name,spec,pos) VALUES('f2','NullDue','{"due":null,"status":"done"}','a2')`,
		`INSERT INTO filters(id,name,spec,pos) VALUES('f3','Next','{"due":{"kind":"next","days":3},"min_priority":"high","list_ids":[],"text":""}','a3')`,
		`INSERT INTO filters(id,name,spec,pos) VALUES('f4','Null','null','a4')`,
		`INSERT INTO filters(id,name,spec,pos) VALUES('f5','EmptyStatus','{"status":""}','a5')`,
		`INSERT INTO filters(id,name,spec,pos) VALUES('f6','NullTag','{"tags":[null]}','a6')`,
		`INSERT INTO filters(id,name,spec,pos) VALUES('f7','NullList','{"list_ids":[null]}','a7')`)
	web, cookie := exportWeb(t, dir)
	reply := exportFetch(t, web, cookie, "/api/export", nil)
	if reply.status != http.StatusOK {
		t.Fatalf("export: HTTP %d: %s", reply.status, reply.body)
	}
	value := plainJSON(t, reply.body, "Go")
	filters, _ := value["filters"].([]any)
	got := map[string]map[string]any{}
	for _, row := range filters {
		filter, _ := row.(map[string]any)
		id, _ := filter["id"].(string)
		spec, _ := filter["spec"].(map[string]any)
		got[id] = spec
	}
	defaultSpec := map[string]any{"due": map[string]any{"kind": "any"}, "min_priority": "none", "status": "open"}
	for id, want := range map[string]map[string]any{
		"f1": defaultSpec,
		"f2": defaultSpec,
		"f3": {"due": map[string]any{"kind": "next", "days": json.Number("3")}, "min_priority": "high", "status": "open"},
		"f4": defaultSpec,
		"f5": defaultSpec,
		"f6": defaultSpec,
		"f7": defaultSpec,
	} {
		if !reflect.DeepEqual(got[id], want) {
			t.Errorf("filter %s spec = %#v, want %#v", id, got[id], want)
		}
	}
}

// TestExportJSONSniffedNamesMatchRust asks the reference export the same
// question about the same store: GİF is not folded to gif, so the PDF bytes
// decide, while an ASCII GIF keeps image/gif even though the bytes are a PDF.
func TestExportJSONSniffedNamesMatchRust(t *testing.T) {
	if os.Getenv("LISTS_RUST_READER") == "" || os.Getenv("LISTS_RUST_WEB") == "" {
		t.Skip("set LISTS_RUST_READER and LISTS_RUST_WEB to the baseline Rust binaries")
	}
	dir := exportSeedStore(t)
	task := exportStoreValue(t, dir, "SELECT id FROM tasks LIMIT 1")
	body := "%PDF-1.4\nscan\n%%EOF\n"
	digest := exportBlob(t, dir, body)
	size := fmt.Sprint(len(body))
	execStoreSQL(t, dir,
		"INSERT INTO attachments(id,task_id,name,mime,size,sha256) VALUES('a1','"+task+"','scan.GİF','application/octet-stream',"+size+",'"+digest+"')",
		"INSERT INTO attachments(id,task_id,name,mime,size,sha256) VALUES('a2','"+task+"','scan.GIF','image/gif',"+size+",'"+digest+"')")
	rust := rustExportReplies(t, dir, []string{""})[0]
	if rust.status != http.StatusOK {
		t.Fatalf("Rust export: HTTP %d: %s", rust.status, rust.body)
	}
	rustFiles, _ := exportTaskJSON(t, rust, task)["attachments"].([]any)
	want := []struct{ name, mime string }{
		{"scan.GİF", "application/pdf"},
		{"scan.GIF", "image/gif"},
	}
	if len(rustFiles) != len(want) {
		t.Fatalf("Rust attachments = %#v, want %d", rustFiles, len(want))
	}
	for i, expected := range want {
		file, _ := rustFiles[i].(map[string]any)
		if file["name"] != expected.name || file["mime"] != expected.mime {
			t.Fatalf("Rust attachment %d = %#v, want %s/%s", i, file, expected.name, expected.mime)
		}
	}
	web, cookie := exportWeb(t, dir)
	reply := exportFetch(t, web, cookie, "/api/export", nil)
	if reply.status != http.StatusOK {
		t.Fatalf("Go export: HTTP %d: %s", reply.status, reply.body)
	}
	goFiles, _ := exportTaskJSON(t, reply, task)["attachments"].([]any)
	if !reflect.DeepEqual(goFiles, rustFiles) {
		t.Errorf("Go attachments = %#v, Rust attachments = %#v", goFiles, rustFiles)
	}
}

// TestFilterScopeFallsBackToTheDefaultSpec pins the stored-spec read of the
// filter view: a status serde cannot name and a null in a string array reset
// the whole spec to its defaults, so an old completed task stays out of an
// open-scope response.
func TestFilterScopeFallsBackToTheDefaultSpec(t *testing.T) {
	reader := os.Getenv("LISTS_RUST_READER")
	if reader == "" {
		t.Skip("set LISTS_RUST_READER to the baseline lists example")
	}
	dir := t.TempDir()
	for _, title := range []string{"open task", "old done"} {
		if out, err := exec.CommandContext(t.Context(), reader, dir, "add", title).CombinedOutput(); err != nil {
			t.Fatalf("seed %q: %v: %s", title, err, out)
		}
	}
	open := exportStoreValue(t, dir, "SELECT id FROM tasks WHERE title='open task'")
	oldDone := exportStoreValue(t, dir, "SELECT id FROM tasks WHERE title='old done'")
	execStoreSQL(t, dir,
		"UPDATE tasks SET done='2020-01-02T10:00', done_stamp='000000000000' WHERE id='"+oldDone+"'",
		`INSERT INTO filters(id,name,spec,pos) VALUES('fopen','Open','{"status":"open"}','a1')`,
		`INSERT INTO filters(id,name,spec,pos) VALUES('fdone','Done','{"status":"done"}','a2')`,
		`INSERT INTO filters(id,name,spec,pos) VALUES('fempty','Empty','{"status":""}','a3')`,
		`INSERT INTO filters(id,name,spec,pos) VALUES('ftag','Null tag','{"tags":[null],"status":"done"}','a4')`,
		`INSERT INTO filters(id,name,spec,pos) VALUES('flist','Null list','{"list_ids":[null],"status":"done"}','a5')`)
	web, cookie := exportWeb(t, dir)
	ids := func(id string) map[string]bool {
		t.Helper()
		reply := exportFetch(t, web, cookie, "/api/tasks?scope=filter:"+id, nil)
		if reply.status != http.StatusOK {
			t.Fatalf("filter %s: HTTP %d: %s", id, reply.status, reply.body)
		}
		var rows []struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(reply.body, &rows); err != nil {
			t.Fatalf("filter %s reply: %v: %s", id, err, reply.body)
		}
		got := map[string]bool{}
		for _, row := range rows {
			got[row.ID] = true
		}
		return got
	}
	for id, want := range map[string]map[string]bool{
		"fopen":  {open: true},
		"fdone":  {oldDone: true},
		"fempty": {open: true},
		"ftag":   {open: true},
		"flist":  {open: true},
	} {
		if got := ids(id); !reflect.DeepEqual(got, want) {
			t.Errorf("filter %s returned %v, want %v", id, got, want)
		}
	}
}

// TestExportBodyFollowsTheBrowserZone pins the zone header on the whole
// request: only the body's timestamp moves with it, and the download keeps the
// server's date.
func TestExportBodyFollowsTheBrowserZone(t *testing.T) {
	dir := exportSeedStore(t)
	web, cookie := exportWeb(t, dir)
	browser := time.FixedZone("browser", -12*60*60)
	header := http.Header{}
	header.Set("X-Lists-Zone", "-720")
	before := time.Now()
	reply := exportFetch(t, web, cookie, "/api/export", header)
	after := time.Now()
	if reply.status != http.StatusOK {
		t.Fatalf("export: HTTP %d: %s", reply.status, reply.body)
	}
	exported, _ := plainJSON(t, reply.body, "Go")["exported"].(string)
	moment, err := time.ParseInLocation("2006-01-02T15:04", exported, browser)
	if err != nil {
		t.Fatalf("exported = %q: %v", exported, err)
	}
	if moment.Before(before.In(browser).Add(-time.Minute)) || moment.After(after.In(browser).Add(time.Minute)) {
		t.Fatalf("exported %q is not the browser's moment (%s .. %s)",
			exported, before.In(browser).Format("2006-01-02T15:04"), after.In(browser).Format("2006-01-02T15:04"))
	}
	disposition := reply.header.Get("Content-Disposition")
	if !strings.Contains(disposition, "Lists-"+before.Format("2006-01-02")+".json") &&
		!strings.Contains(disposition, "Lists-"+after.Format("2006-01-02")+".json") {
		t.Errorf("Content-Disposition = %q, want the server's date", disposition)
	}
}

// TestExportReadsTheStoreWithoutChangingIt pins the read-only transaction: no
// file of the store changes across a JSON, a Markdown and a one-list export.
func TestExportReadsTheStoreWithoutChangingIt(t *testing.T) {
	dir := exportSeedStore(t)
	web, cookie := exportWeb(t, dir)
	before := exportDirDigest(t, dir)
	for _, target := range []string{"/api/export", "/api/export?format=markdown", "/api/export?list=inbox"} {
		if reply := exportFetch(t, web, cookie, target, nil); reply.status != http.StatusOK {
			t.Fatalf("GET %s: HTTP %d: %s", target, reply.status, reply.body)
		}
	}
	after := exportDirDigest(t, dir)
	if !reflect.DeepEqual(before, after) {
		t.Fatalf("the export changed the store:\nbefore: %v\nafter:  %v", before, after)
	}
}
