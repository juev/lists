package main

import (
	"database/sql"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

const (
	calDAVHomeListing  = "PROPFIND /calendar/ depth=1"
	calDAVInboxHref    = "/calendar/lists-inbox/"
	calDAVInboxListing = "PROPFIND " + calDAVInboxHref + " depth=1"
)

// C19: both kinds of change stamp skip object reads; a local write invalidates
// the shortcut for that calendar. A server without either stamp is always read.
func TestCalDAVReportChangeStampsWithRust(t *testing.T) {
	for _, mode := range []struct {
		name  string
		flags []string
	}{
		{name: "tag-only", flags: []string{".no-sync"}},
		{name: "token-only", flags: []string{".no-ctag"}},
		{name: "no-stamps", flags: []string{".no-ctag", ".no-sync"}},
	} {
		t.Run(mode.name, func(t *testing.T) {
			dir, binary, rust := calDAVCollectionsFixture(t)
			for _, flag := range mode.flags {
				writeCalDAVFixtureFile(t, filepath.Join(dir, flag), "")
			}
			address := startRustWebDAV(t, binary, dir).String() + "/calendar/"
			goSync, rustDir, listID, taskID := seedCalDAVCollection(t, address, rust)
			requests := filepath.Join(dir, ".requests")
			project := "/calendar/" + listID + "/"
			projectListing := "PROPFIND " + project + " depth=1"
			idle := []string{calDAVHomeListing}
			if mode.name == "no-stamps" {
				idle = append(idle, projectListing, calDAVInboxListing)
			}
			report, trace := runCalDAVReportTrace(t, goSync, requests)
			if report != (registerSyncReport{}) {
				t.Fatalf("idle sync: %+v", report)
			}
			assertCalDAVReportTrace(t, trace, idle...)

			goSync.now = time.Now()
			if err := renameTask(t.Context(), goSync.db, taskID, "Review again", goSync.now); err != nil {
				t.Fatal(err)
			}
			report, trace = runCalDAVReportTrace(t, goSync, requests)
			if report != (registerSyncReport{Pushed: 1}) {
				t.Fatalf("publish the local edit: %+v", report)
			}
			assertCalDAVReportTrace(t, trace, append(slices.Clone(idle), "PUT "+project+calDAVObjectName(taskID))...)

			report, trace = runCalDAVReportTrace(t, goSync, requests)
			if report != (registerSyncReport{}) {
				t.Fatalf("refresh the stamp after the write: %+v", report)
			}
			refreshed := idle
			if mode.name != "no-stamps" {
				projectRead := projectListing
				delta := "REPORT " + project + " sync-collection"
				if mode.name == "token-only" && slices.Contains(trace, delta) {
					projectRead = delta
				}
				refreshed = append(slices.Clone(idle), projectRead)
			}
			assertCalDAVReportTrace(t, trace, refreshed...)

			report, trace = runCalDAVReportTrace(t, goSync, requests)
			if report != (registerSyncReport{}) {
				t.Fatalf("settled sync: %+v", report)
			}
			assertCalDAVReportTrace(t, trace, idle...)
			rust(rustDir, "sync")
			assertCalDAVReportTask(t, importOpen(t, rustDir), taskID, listID, "Review again", "", false)
		})
	}
}

// C20: a delta covers one update and one real deletion. Neither an expired
// token nor a partial response may put an unchanged task in Trash.
func TestCalDAVReportDeltaWithRust(t *testing.T) {
	for _, mode := range []string{"delta", "forgotten-token", "incomplete-report"} {
		t.Run(mode, func(t *testing.T) {
			dir, binary, rust := calDAVCollectionsFixture(t)
			upstream := startRustWebDAV(t, binary, dir)
			address := upstream.String() + "/calendar/"
			var misleadingHref atomic.Pointer[string]
			var omittedToken atomic.Bool
			if mode == "incomplete-report" {
				address = startCalDAVReportProxy(t, upstream, true, func(body string) (string, error) {
					href := misleadingHref.Load()
					if href == nil {
						return body, nil
					}
					prefix, _, ok := strings.Cut(body, "<d:sync-token>")
					if !ok {
						return "", fmt.Errorf("Rust sync-collection response has no token")
					}
					omittedToken.Store(true)
					return prefix + "<d:response><d:href>" + *href + "</d:href>" +
						"<d:status>HTTP/1.1 404 Not Found</d:status></d:response></d:multistatus>", nil
				}) + "/calendar/"
			}
			goSync, rustDir, listID, edited := seedCalDAVCollection(t, address, rust)
			project := "/calendar/" + listID + "/"
			discarded := addCalDAVReportTask(t, goSync, listID, "Discard")
			unchanged := addCalDAVReportTask(t, goSync, listID, "Keep")
			inbox := addCalDAVReportTask(t, goSync, "inbox", "Inbox task")
			requests := filepath.Join(dir, ".requests")
			runCalDAVReportTrace(t, goSync, requests)
			runCalDAVReportTrace(t, goSync, requests)
			rust(rustDir, "sync")

			rust(rustDir, "note", edited, "Changed in Rust")
			rust(rustDir, "sync")
			projectDir := filepath.Join(dir, "calendar", listID)
			if err := os.Remove(filepath.Join(projectDir, calDAVObjectName(discarded))); err != nil {
				t.Fatal(err)
			}
			if mode == "forgotten-token" {
				snapshots, err := filepath.Glob(filepath.Join(projectDir, ".sync-*"))
				if err != nil || len(snapshots) == 0 {
					t.Fatalf("find the Rust fixture's saved sync tokens: %v (%v)", snapshots, err)
				}
				for _, path := range snapshots {
					if err := os.Remove(path); err != nil {
						t.Fatal(err)
					}
				}
			}
			if mode == "incomplete-report" {
				href := project + calDAVObjectName(unchanged)
				misleadingHref.Store(&href)
			}
			goSync.now = time.Now()
			report, trace := runCalDAVReportTrace(t, goSync, requests)
			misleadingHref.Store(nil)
			if mode == "incomplete-report" && !omittedToken.Load() {
				t.Fatal("the proxy did not receive a successful Rust sync-collection response")
			}
			if report.Pulled == 0 || report.Pushed != 0 {
				t.Fatalf("receive the remote changes: %+v", report)
			}
			want := []string{calDAVHomeListing, "REPORT " + project + " sync-collection"}
			if mode != "delta" {
				want = append(want, "PROPFIND "+project+" depth=1")
			}
			want = append(want, "GET "+project+calDAVObjectName(edited))
			if !slices.Equal(trace, want) {
				t.Fatalf("delta/fallback requests:\n%s\nwant:\n%s", strings.Join(trace, "\n"), strings.Join(want, "\n"))
			}
			rust(rustDir, "sync")
			for _, db := range []*sql.DB{goSync.db, importOpen(t, rustDir)} {
				assertCalDAVReportTask(t, db, edited, listID, "Review", "Changed in Rust", false)
				assertCalDAVReportTask(t, db, discarded, listID, "Discard", "", true)
				assertCalDAVReportTask(t, db, unchanged, listID, "Keep", "", false)
				assertCalDAVReportTask(t, db, inbox, "inbox", "Inbox task", "", false)
			}
		})
	}
}

// C21: first read of 25 Rust VTODOs needs batches of 20 and 5, with a direct
// GET only for the omitted object, or one GET per object without REPORT.
func TestCalDAVReportMultigetWithRust(t *testing.T) {
	dir, binary, rust := calDAVCollectionsFixture(t)
	upstream := startRustWebDAV(t, binary, dir)
	rustDir := t.TempDir()
	rust(rustDir, "caldav", upstream.String()+"/calendar/", "user")
	var ids, titles []string
	for i := 1; i <= 25; i++ {
		title := fmt.Sprintf("Batch task %02d", i)
		ids = append(ids, strings.TrimSpace(rust(rustDir, "add", title)))
		titles = append(titles, title)
	}
	rust(rustDir, "sync")

	for _, mode := range []string{"complete", "omitted-object", "no-reports"} {
		t.Run(mode, func(t *testing.T) {
			requests := filepath.Join(dir, ".requests")
			omitted := calDAVInboxHref + calDAVObjectName(ids[0])
			batches := make(chan int, len(ids))
			address := startCalDAVReportProxy(t, upstream, false, func(body string) (string, error) {
				batches <- strings.Count(body, "<d:response>")
				if mode == "omitted-object" {
					start := "<d:response><d:href>" + omitted + "</d:href>"
					before, part, found := strings.Cut(body, start)
					if found {
						_, after, ok := strings.Cut(part, "</d:response>")
						if !ok {
							return "", fmt.Errorf("Rust multiget response has no closing response tag")
						}
						return before + after, nil
					}
				}
				return body, nil
			}) + "/calendar/"
			if mode == "no-reports" {
				flag := filepath.Join(dir, ".no-report")
				writeCalDAVFixtureFile(t, flag, "")
				defer func() {
					if err := os.Remove(flag); err != nil {
						t.Error(err)
					}
				}()
			}
			goDir := t.TempDir()
			rust(goDir, "caldav", address, "user")
			goSync := calDAVExchange{
				ctx: t.Context(), db: importOpen(t, goDir), root: openFolderTestRoot(t, goDir),
				address: address, user: "user", password: "secret", now: time.Now(),
			}
			report, trace := runCalDAVReportTrace(t, goSync, requests)
			if report.Pulled == 0 || report.Pushed != 0 {
				t.Fatalf("read a calendar full of Rust tasks: %+v", report)
			}
			assertCalDAVReadOnly(t, requests)
			reportLine := "REPORT " + calDAVInboxHref + " calendar-multiget"
			var gotReports int
			var gotGets []string
			for _, request := range trace {
				switch {
				case request == reportLine:
					gotReports++
				case strings.HasPrefix(request, "GET "):
					gotGets = append(gotGets, request)
				}
			}
			var gotSizes []int
			for len(batches) > 0 {
				gotSizes = append(gotSizes, <-batches)
			}
			wantReports, wantSizes := 2, []int{20, 5}
			var wantGets []string
			switch mode {
			case "no-reports":
				wantReports, wantSizes = 1, nil
				for _, id := range ids {
					wantGets = append(wantGets, "GET "+calDAVInboxHref+calDAVObjectName(id))
				}
			case "omitted-object":
				wantGets = []string{"GET " + omitted}
			}
			if gotReports != wantReports || !slices.Equal(gotSizes, wantSizes) ||
				!slices.Equal(slices.Sorted(slices.Values(gotGets)), slices.Sorted(slices.Values(wantGets))) {
				t.Errorf("multiget: got %d attempts, batch sizes %v and GETs %v; want %d, %v and %v\ntrace: %v",
					gotReports, gotSizes, gotGets, wantReports, wantSizes, wantGets, trace)
			}
			for i, id := range ids {
				assertCalDAVReportTask(t, goSync.db, id, "inbox", titles[i], "", false)
			}
			if got := syncMergeText(t, goSync.db, `SELECT count(*) FROM tasks WHERE eff_deleted=0 AND purged=0`); got != "25" {
				t.Errorf("want 25 active tasks, got %s", got)
			}
		})
	}
}

func runCalDAVReportTrace(t *testing.T, session calDAVExchange, requests string) (registerSyncReport, []string) {
	t.Helper()
	writeCalDAVFixtureFile(t, requests, "")
	report, err := session.run()
	trace := strings.Split(strings.TrimSpace(string(folderTestRead(t, requests))), "\n")
	if err != nil {
		t.Fatalf("sync: %+v, %v\ntrace: %v", report, err, trace)
	}
	return report, trace
}

func assertCalDAVReportTrace(t *testing.T, got []string, want ...string) {
	t.Helper()
	if !slices.Equal(slices.Sorted(slices.Values(got)), slices.Sorted(slices.Values(want))) {
		t.Fatalf("DAV requests:\n%s\nwant:\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
}

func addCalDAVReportTask(t *testing.T, session calDAVExchange, list, title string) string {
	t.Helper()
	tx, err := session.db.BeginTx(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	task, _, err := insertTask(t.Context(), tx, title, list, taskPosition("", ""), "", nil, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	return task.ID
}

func assertCalDAVReportTask(t *testing.T, db *sql.DB, id, list, title, notes string, deleted bool) {
	t.Helper()
	var gotList, gotTitle, gotNotes string
	var gotDeleted bool
	err := db.QueryRowContext(t.Context(), `SELECT list_id,title,notes,deleted FROM tasks WHERE id=? AND purged=0`, id).
		Scan(&gotList, &gotTitle, &gotNotes, &gotDeleted)
	if err != nil || gotList != list || gotTitle != title || gotNotes != notes || gotDeleted != deleted {
		t.Errorf("task %s: got (%q, %q, %q, deleted=%t, err=%v), want (%q, %q, %q, deleted=%t)",
			id, gotList, gotTitle, gotNotes, gotDeleted, err, list, title, notes, deleted)
	}
}

// Use the Rust endpoint and modify only a successful REPORT response of the selected kind.
func startCalDAVReportProxy(t *testing.T, upstream *url.URL, syncCollection bool, transform func(string) (string, error)) string {
	t.Helper()
	proxy := &httputil.ReverseProxy{
		Rewrite: func(req *httputil.ProxyRequest) { req.SetURL(upstream) },
		ModifyResponse: func(response *http.Response) error {
			request := response.Request
			if request.Method != "REPORT" || (request.Header.Get("Depth") != "") != syncCollection ||
				response.StatusCode != http.StatusMultiStatus {
				return nil
			}
			data, err := io.ReadAll(response.Body)
			response.Body.Close()
			if err != nil {
				return err
			}
			body, err := transform(string(data))
			if err != nil {
				return err
			}
			response.Body = io.NopCloser(strings.NewReader(body))
			response.ContentLength = int64(len(body))
			response.Header.Set("Content-Length", strconv.Itoa(len(body)))
			return nil
		},
	}
	server := httptest.NewServer(proxy)
	t.Cleanup(server.Close)
	return server.URL
}
