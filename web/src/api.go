package main

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/juev/lists/web/internal/store"
	"golang.org/x/text/cases"
	"golang.org/x/text/language"
)

const (
	sessionCookie = "lists_session"
	loginWindow   = time.Minute
	loginLimit    = 5
	loginClients  = 10000
	loginMaxBody  = 4096
	callMaxBody   = 64 * 1024 * 1024
)

// sessionTTL is how long a login lasts. It is a variable, not a constant,
// because a test that exercises a session expiring while a request is in
// flight pins a short lifetime; production reads the same value everywhere.
var sessionTTL = 30 * 24 * time.Hour

func apiJSON(w http.ResponseWriter, status int, value any) {
	if reply, ok := w.(*replyValue); ok {
		reply.status = status
		reply.value = value
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func apiError(w http.ResponseWriter, status int, message string) {
	apiJSON(w, status, map[string]string{"error": message})
}

// replyValue records a /api/call reply instead of encoding it, so the session
// lock can be released before anything reaches the client. It holds the status
// and the value, never the encoded response: the bytes are produced once, on
// the real ResponseWriter, after the lock is free. A client that stops reading
// therefore cannot hold the shared lock, and a large reply is not copied into
// an intermediate buffer.
type replyValue struct {
	status int
	value  any
}

func (r *replyValue) Header() http.Header { return http.Header{} }

func (r *replyValue) WriteHeader(status int) {
	if r.status == 0 {
		r.status = status
	}
}

// Write is unreachable: apiJSON and apiError store the value instead of
// encoding it. Returning an error makes an accidental direct write fail loudly
// rather than silently dropping response bytes.
func (r *replyValue) Write([]byte) (int, error) {
	return 0, errors.New("reply is encoded after the session lock is released")
}

func requestTime(r *http.Request) time.Time {
	now := time.Now()
	if zone, err := strconv.Atoi(strings.TrimSpace(r.Header.Get("X-Lists-Zone"))); err == nil && zone >= -840 && zone <= 840 {
		return now.In(time.FixedZone("browser", zone*60))
	}
	return now
}

func webRoutes(version string, db *sql.DB, dir, password string, secure bool, limits store.Limits) http.Handler {
	routes := publicRoutes(version)
	var mu sync.Mutex
	sessions := make(map[string]time.Time)
	history := make(map[string][][]taskEdit)
	pushEdit := func(session string, edits []taskEdit) {
		stack := history[session]
		if len(stack) == 100 {
			stack = slices.Delete(stack, 0, 1)
		}
		history[session] = append(stack, edits)
	}
	attempts := make(map[string][]time.Time)
	expected := sha256.Sum256([]byte(password))

	routes.HandleFunc("GET /auth/methods", func(w http.ResponseWriter, _ *http.Request) {
		apiJSON(w, 200, map[string]bool{"password": password != "", "oidc": false})
	})
	routes.HandleFunc("POST /api/login", func(w http.ResponseWriter, r *http.Request) {
		if r.ContentLength > loginMaxBody {
			apiError(w, 413, "too large")
			return
		}
		client, _, _ := net.SplitHostPort(r.RemoteAddr)
		mu.Lock()
		now := time.Now()
		times := attempts[client]
		for len(times) != 0 && now.Sub(times[0]) >= loginWindow {
			times = times[1:]
		}
		wait := time.Duration(0)
		if len(times) >= loginLimit {
			wait = loginWindow - now.Sub(times[0])
		} else {
			if len(attempts) >= loginClients && len(times) == 0 {
				for k, seen := range attempts {
					if now.Sub(seen[len(seen)-1]) >= loginWindow {
						delete(attempts, k)
					}
				}
				if len(attempts) >= loginClients {
					wait = loginWindow
				}
			}
			if wait == 0 {
				attempts[client] = append(times, now)
			}
		}
		mu.Unlock()
		if wait != 0 {
			w.Header().Set("Retry-After", strconv.FormatInt(int64(wait/time.Second)+1, 10))
			apiError(w, 429, "too many failed logins")
			return
		}
		body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, loginMaxBody))
		if err != nil {
			var tooLarge *http.MaxBytesError
			if errors.As(err, &tooLarge) {
				apiError(w, 413, "too large")
			} else {
				apiError(w, 400, "unreadable body")
			}
			return
		}
		var fields map[string]json.RawMessage
		var given string
		if password == "" || json.Unmarshal(body, &fields) != nil || json.Unmarshal(fields["password"], &given) != nil {
			apiError(w, 401, "wrong password")
			return
		}
		digest := sha256.Sum256([]byte(given))
		if subtle.ConstantTimeCompare(expected[:], digest[:]) != 1 {
			apiError(w, 401, "wrong password")
			return
		}
		var secret [32]byte
		if _, err := rand.Read(secret[:]); err != nil {
			apiError(w, 500, "could not create session")
			return
		}
		token := hex.EncodeToString(secret[:])
		mu.Lock()
		delete(attempts, client)
		now = time.Now()
		for key, until := range sessions {
			if !now.Before(until) {
				delete(sessions, key)
				delete(history, key)
			}
		}
		sessions[token] = now.Add(sessionTTL)
		mu.Unlock()
		http.SetCookie(w, &http.Cookie{Name: sessionCookie, Value: token, Path: "/", HttpOnly: true,
			Secure: secure, SameSite: http.SameSiteStrictMode, MaxAge: int(sessionTTL / time.Second)})
		apiJSON(w, 200, map[string]bool{"ok": true})
	})
	routes.HandleFunc("/api/", func(w http.ResponseWriter, r *http.Request) {
		if slices.ContainsFunc(r.Header.Values("Authorization"), func(value string) bool {
			return strings.HasPrefix(value, "Bearer ")
		}) {
			apiError(w, 401, "unknown or revoked token")
			return
		}
		cookie, err := r.Cookie(sessionCookie)
		if err != nil {
			apiError(w, 401, "login required")
			return
		}
		mu.Lock()
		valid := time.Now().Before(sessions[cookie.Value])
		if !valid {
			delete(sessions, cookie.Value)
			delete(history, cookie.Value)
		}
		mu.Unlock()
		if !valid {
			apiError(w, 401, "login required")
			return
		}
		if r.Method == http.MethodPost && len(r.Header.Values("X-Lists")) == 0 {
			apiError(w, 400, "missing X-Lists header")
			return
		}
		switch {
		case (r.Method == http.MethodGet || r.Method == http.MethodHead) && r.URL.Path == "/api/file":
			if db == nil {
				apiError(w, 503, "task store unavailable")
				return
			}
			serveAttachment(w, r, db, dir)
		case r.Method == http.MethodPost && r.URL.Path == "/api/upload":
			if db == nil {
				apiError(w, 503, "task store unavailable")
				return
			}
			serveUpload(w, r, db, dir, limits, uploadHistory{
				mu: &mu,
				// Called with mu held before any publication and again after
				// the upload's last filesystem step, immediately before its
				// COMMIT. /api/call and /api/logout take the same lock, so a
				// logout or an expiry cleanup cannot run between either check
				// and the history entry the upload appends: a session that
				// died while the body was still arriving leaves no attachment,
				// restores no existing blob and leaves no unreachable history
				// behind, and a login that expires while the publication is in
				// flight is caught at the last boundary.
				revalidate: func() error {
					until, ok := sessions[cookie.Value]
					if !ok || !time.Now().Before(until) {
						delete(sessions, cookie.Value)
						delete(history, cookie.Value)
						return errUploadSessionGone
					}
					return nil
				},
				record: func(edits []taskEdit) { pushEdit(cookie.Value, edits) },
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/task":
			if db == nil {
				apiError(w, 503, "task store unavailable")
				return
			}
			id := r.URL.Query().Get("id")
			task, subs, files, err := store.TaskDetails(r.Context(), db, dir, id)
			switch {
			case errors.Is(err, sql.ErrNoRows):
				apiError(w, 404, "task "+id)
			case err != nil:
				apiError(w, 500, "could not read task")
			default:
				spans, tables := webMarkdown(task.Notes)
				apiJSON(w, 200, map[string]any{"task": task, "subtasks": subs, "attachments": files, "markdown": spans, "tables": tables})
			}
		case r.Method == http.MethodGet && (r.URL.Path == "/api/tasks" || r.URL.Path == "/api/overview"):
			if db == nil {
				apiError(w, 503, "task store unavailable")
				return
			}
			now := requestTime(r)
			if r.URL.Path == "/api/overview" {
				overview, err := store.Overview(r.Context(), db, now)
				switch {
				case errors.Is(err, store.ErrOverviewSync):
					apiError(w, 501, err.Error())
				case err != nil:
					apiError(w, 500, "could not read overview")
				default:
					apiJSON(w, 200, overview)
				}
				return
			}
			scope := r.URL.Query().Get("scope")
			var rows any
			var err error
			switch scope {
			case "completed", "wontdo":
				rows, err = store.CompletedTasks(r.Context(), db, scope == "wontdo")
			case "trash":
				rows, err = store.TrashTasks(r.Context(), db)
			case "upcoming":
				rows, err = store.UpcomingTasks(r.Context(), db, now)
			case "all":
				rows, err = store.AllTasks(r.Context(), db, now)
			case "today":
				rows, err = store.TodayTasks(r.Context(), db, now)
			case "inbox":
				rows, err = store.ListTasks(r.Context(), db, now, "inbox")
			default:
				kind, id, ok := strings.Cut(scope, ":")
				if !ok {
					apiError(w, 400, "bad scope")
					return
				}
				switch kind {
				case "list":
					rows, err = store.ListTasks(r.Context(), db, now, id)
				case "project":
					rows, err = store.ProjectTasks(r.Context(), db, now, id)
				case "search":
					rows, err = store.SearchTasks(r.Context(), db, id)
				case "tag":
					rows, err = store.TagTasks(r.Context(), db, now, id)
				case "filter":
					rows, err = store.FilterTasks(r.Context(), db, now, id)
				default:
					apiError(w, 400, "bad scope")
					return
				}
			}
			if errors.Is(err, sql.ErrNoRows) {
				kind, id, ok := strings.Cut(scope, ":")
				if !ok {
					kind, id = "list", scope
				}
				apiError(w, 404, kind+" "+id)
				return
			}
			if errors.Is(err, store.ErrTitleSort) {
				apiError(w, 501, err.Error())
				return
			}
			if err != nil {
				apiError(w, 500, "could not read tasks")
				return
			}
			apiJSON(w, 200, rows)
		case r.Method == http.MethodPost && r.URL.Path == "/api/call":
			if db == nil {
				apiError(w, 503, "task store unavailable")
				return
			}
			body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, callMaxBody))
			if err != nil {
				var tooLarge *http.MaxBytesError
				if errors.As(err, &tooLarge) {
					apiError(w, 413, "too large")
				} else {
					apiError(w, 400, "unreadable body")
				}
				return
			}
			var fields map[string]json.RawMessage
			var op string
			if !utf8.Valid(body) || json.Unmarshal(body, &fields) != nil || json.Unmarshal(fields["op"], &op) != nil || op == "" {
				apiError(w, 400, "invalid operation")
				return
			}
			// The reply value is deferred, not encoded, so the session lock is
			// released before anything reaches the client, as it is for the
			// body read above: an unbounded write must not hold other
			// sessions out, and a large reply must not be copied into an
			// intermediate buffer. The value is encoded on the real writer
			// after the unlock, preserving the status and headers apiJSON and
			// apiError set for every branch.
			client, reply := w, &replyValue{}
			w = reply
			mu.Lock()
			defer func() {
				mu.Unlock()
				if reply.status == 0 {
					reply.status = http.StatusOK
				}
				apiJSON(client, reply.status, reply.value)
			}()
			if !time.Now().Before(sessions[cookie.Value]) {
				apiError(w, 401, "login required")
				return
			}
			stack := history[cookie.Value]
			switch op {
			case "renameList", "setListColor", "setListSort", "setListShowDone":
				var id string
				if json.Unmarshal(fields["id"], &id) != nil || id == "" || len(id) > 200 {
					apiError(w, 400, "invalid list id")
					return
				}
				var key string
				var value any
				var text *string
				_ = json.Unmarshal(fields["value"], &text)
				switch op {
				case "renameList":
					if text == nil || strings.TrimSpace(*text) == "" {
						apiError(w, 400, errListName.Error())
						return
					}
					key, value = "name", strings.TrimSpace(*text)
				case "setListColor":
					key, value = "color", ""
					if text != nil {
						value = *text
					}
				case "setListSort":
					if text == nil {
						apiError(w, 400, "value")
						return
					}
					key, value = "sort", "manual"
					switch *text {
					case "due", "start", "priority":
						value = *text
					case "title":
						apiError(w, 501, store.ErrTitleSort.Error())
						return
					}
				case "setListShowDone":
					var show bool
					_ = json.Unmarshal(fields["value"], &show)
					key, value = "show_done", show
				}
				raw, _ := json.Marshal(value)
				_, err := writeField(r.Context(), db, "list", id, key, string(raw), "", time.Now())
				switch {
				case errors.Is(err, sql.ErrNoRows):
					apiError(w, 404, "list not found")
				case err != nil:
					apiError(w, 500, "could not update list")
				default:
					apiJSON(w, 200, map[string]bool{"ok": true})
				}
			case "createFilter", "updateFilter":
				var name string
				if json.Unmarshal(fields["name"], &name) != nil || strings.TrimSpace(name) == "" {
					apiError(w, 400, "filter name is empty")
					return
				}
				spec, err := store.NormalizeFilter(fields["spec"])
				if err != nil {
					apiError(w, 400, err.Error())
					return
				}
				if op == "updateFilter" {
					var id string
					if json.Unmarshal(fields["id"], &id) != nil || id == "" || len(id) > 200 {
						apiError(w, 400, "invalid filter id")
						return
					}
					switch err := updateFilter(r.Context(), db, id, strings.TrimSpace(name), spec, time.Now()); {
					case errors.Is(err, sql.ErrNoRows):
						apiError(w, 404, "filter not found")
					case err != nil:
						apiError(w, 500, "could not update filter")
					default:
						apiJSON(w, 200, map[string]bool{"ok": true})
					}
					return
				}
				id, err := createFilter(r.Context(), db, strings.TrimSpace(name), spec, time.Now())
				if err != nil {
					apiError(w, 500, "could not create filter")
					return
				}
				apiJSON(w, 200, map[string]string{"id": id})
			case "emptyTrash", "clearCompleted":
				predicate := store.TrashPredicate
				var args []any
				if op == "clearCompleted" {
					predicate = store.CompletedPredicate
					if raw := fields["before"]; len(raw) != 0 && string(raw) != "null" {
						var before string
						if json.Unmarshal(raw, &before) != nil || len(before) != len(time.DateOnly) {
							apiError(w, 400, "invalid cutoff date")
							return
						}
						if _, err := time.Parse(time.DateOnly, before); err != nil {
							apiError(w, 400, "invalid cutoff date")
							return
						}
						predicate += ` AND substr(t.done,1,10) < ?`
						args = []any{before}
					}
				}
				removed, err := purgeTasks(r.Context(), db, time.Now(), predicate, args...)
				if err != nil {
					apiError(w, 500, "could not purge tasks")
					return
				}
				apiJSON(w, 200, map[string]int{"removed": removed})
			case "deleteFilter", "removeAttachment":
				kind := "filter"
				if op == "removeAttachment" {
					kind = "attachment"
				}
				var id string
				if json.Unmarshal(fields["id"], &id) != nil || id == "" || len(id) > 200 {
					apiError(w, 400, "invalid "+kind+" id")
					return
				}
				edit, err := writeField(r.Context(), db, kind, id, "deleted", "true", "", time.Now())
				if err != nil {
					apiError(w, 500, "could not delete "+kind)
					return
				}
				if kind == "attachment" {
					pushEdit(cookie.Value, []taskEdit{edit})
				}
				apiJSON(w, 200, map[string]bool{"ok": true})
			case "deleteList":
				var id string
				if json.Unmarshal(fields["id"], &id) != nil || id == "" || len(id) > 200 {
					apiError(w, 400, "invalid list id")
					return
				}
				switch err := deleteList(r.Context(), db, id, time.Now()); {
				case errors.Is(err, errDeleteInbox):
					apiError(w, 400, err.Error())
				case errors.Is(err, sql.ErrNoRows):
					apiError(w, 404, "list not found")
				case err != nil:
					apiError(w, 500, "could not delete list")
				default:
					apiJSON(w, 200, map[string]bool{"ok": true})
				}
			case "createList":
				var name string
				if json.Unmarshal(fields["name"], &name) != nil {
					apiError(w, 400, "missing name")
					return
				}
				list, err := createList(r.Context(), db, name, time.Now())
				switch {
				case errors.Is(err, errListName):
					apiError(w, 400, err.Error())
				case err != nil:
					apiError(w, 500, "could not create list")
				default:
					apiJSON(w, 200, list)
				}
			case "addSubtask", "quickAdd", "createProject", "duplicate":
				var target, text string
				var task store.OpenTask
				var edits []taskEdit
				var err error
				now := requestTime(r)
				switch op {
				case "duplicate":
					var id string
					if json.Unmarshal(fields["id"], &id) != nil || id == "" || len(id) > 200 {
						apiError(w, 400, errInvalidTaskID.Error())
						return
					}
					task, edits, err = duplicateTask(r.Context(), db, id, now)
				case "addSubtask":
					if json.Unmarshal(fields["parent"], &target) != nil || target == "" || len(target) > 200 {
						apiError(w, 400, errInvalidTaskID.Error())
						return
					}
					if json.Unmarshal(fields["title"], &text) != nil {
						apiError(w, 400, errInvalidTitle.Error())
						return
					}
					task, edits, err = createSubtask(r.Context(), db, target, text, now)
				case "quickAdd":
					if json.Unmarshal(fields["text"], &text) != nil {
						apiError(w, 400, "missing text")
						return
					}
					_ = json.Unmarshal(fields["scope"], &target)
					task, edits, err = quickAdd(r.Context(), db, text, target, now)
				case "createProject":
					if json.Unmarshal(fields["title"], &text) != nil {
						apiError(w, 400, errInvalidTitle.Error())
						return
					}
					_ = json.Unmarshal(fields["scope"], &target)
					task, edits, err = createProject(r.Context(), db, text, target, now)
				}
				switch {
				case errors.Is(err, errInvalidTitle), errors.Is(err, errNestedSubtask), errors.Is(err, errQuickTag):
					apiError(w, 400, err.Error())
				case errors.Is(err, sql.ErrNoRows):
					apiError(w, 404, "creation target not found")
				case err != nil:
					apiError(w, 500, "could not create task")
				default:
					pushEdit(cookie.Value, edits)
					apiJSON(w, 200, task)
				}
			case "setTitle", "setNotes", "setPriority", "setStart", "setDue", "setRemind", "setRepeat", "addTag", "removeTag", "delete", "restore", "setProject":
				field := strings.ToLower(strings.TrimPrefix(op, "set"))
				var id string
				if json.Unmarshal(fields["id"], &id) != nil {
					apiError(w, 400, errInvalidTaskID.Error())
					return
				}
				var edit taskEdit
				var err error
				if op == "addTag" || op == "removeTag" {
					var value string
					if json.Unmarshal(fields["value"], &value) != nil {
						apiError(w, 400, "missing value")
						return
					}
					name := cases.Lower(language.Und).String(strings.TrimLeft(strings.TrimSpace(value), "#"))
					field = "tag:" + name
					if name == "" || (op == "addTag" && strings.ContainsFunc(name, unicode.IsSpace)) {
						apiError(w, 400, "a tag is one word")
						return
					}
					if len(field) > 200 {
						apiError(w, 400, "a tag is longer than 196 bytes")
						return
					}
					edit, err = writeField(r.Context(), db, "task", id, field, strconv.FormatBool(op == "addTag"), "", time.Now())
				} else if op == "delete" || op == "restore" {
					field = "deleted"
					edit, err = writeField(r.Context(), db, "task", id, field, strconv.FormatBool(op == "delete"), "", time.Now())
				} else if field == "repeat" {
					value := string(fields["value"])
					if value == "" {
						value = "null"
					}
					edit, err = writeField(r.Context(), db, "task", id, field, value, "", time.Now())
				} else if field == "project" {
					var project bool
					_ = json.Unmarshal(fields["value"], &project)
					edit, err = writeField(r.Context(), db, "task", id, field, strconv.FormatBool(project), "", time.Now())
				} else if field == "priority" {
					var priority int64
					if json.Unmarshal(fields["value"], &priority) != nil || priority < 1 || priority > 3 {
						priority = 0
					}
					edit, err = writeField(r.Context(), db, "task", id, field, strconv.FormatInt(priority, 10), "", time.Now())
				} else {
					var text string
					if err := json.Unmarshal(fields["value"], &text); err != nil && field == "title" {
						apiError(w, 400, errInvalidTitle.Error())
						return
					}
					edit, err = editTaskText(r.Context(), db, id, field, text, time.Now())
				}
				switch {
				case errors.Is(err, errInvalidTaskID), errors.Is(err, errInvalidTitle), errors.Is(err, errInvalidMoment), errors.Is(err, errInvalidRepeat), errors.Is(err, errSubtaskField), errors.Is(err, errNestedProject), errors.Is(err, errProjectHasTasks):
					apiError(w, 400, err.Error())
				case errors.Is(err, sql.ErrNoRows):
					apiError(w, 404, "task "+id)
				case err != nil:
					apiError(w, 500, "could not write task")
				default:
					if (field == "title" || field == "notes") && len(stack) != 0 && len(stack[len(stack)-1]) == 1 {
						last := &stack[len(stack)-1][0]
						if last.id == id && last.field == field && last.written == edit.previousStamp {
							last.written = edit.written
							apiJSON(w, 200, map[string]bool{"ok": true})
							return
						}
					}
					pushEdit(cookie.Value, []taskEdit{edit})
					apiJSON(w, 200, map[string]bool{"ok": true})
				}
			case "setKeepDone":
				var day string
				var value string
				if json.Unmarshal(fields["value"], &day) == nil && day == "day" {
					value = `"day"`
				} else {
					var seconds *uint64
					if json.Unmarshal(fields["value"], &seconds) != nil || seconds == nil {
						apiError(w, 400, "value")
						return
					}
					n := min(*seconds, 24*60*60)
					if n%60 == 0 {
						value = strconv.FormatUint(n/60, 10)
					} else {
						value = strconv.Quote(strconv.FormatUint(n, 10) + "s")
					}
				}
				if _, err := writeField(r.Context(), db, "settings", "app", "keep_done", value, "", time.Now()); err != nil {
					apiError(w, 500, "could not change completed-task retention")
					return
				}
				apiJSON(w, 200, map[string]bool{"ok": true})
			case "setTodaySort":
				var mode string
				_ = json.Unmarshal(fields["value"], &mode)
				switch mode {
				case "manual", "due", "start", "priority":
				case "title":
					apiError(w, 501, store.ErrTitleSort.Error())
					return
				default:
					apiError(w, 400, "value")
					return
				}
				if _, err := writeField(r.Context(), db, "list", "inbox", "today_sort", strconv.Quote(mode), "", time.Now()); err != nil {
					apiError(w, 500, "could not change Today sort")
					return
				}
				apiJSON(w, 200, map[string]bool{"ok": true})
			case "moveTodayTasks":
				var group string
				var ids []string
				var after *string
				if json.Unmarshal(fields["group"], &group) != nil || group != "current" && group != "overdue" {
					apiError(w, 400, "group")
					return
				}
				if json.Unmarshal(fields["ids"], &ids) != nil || len(ids) == 0 {
					apiError(w, 400, "ids")
					return
				}
				if raw := fields["after"]; raw != nil && (json.Unmarshal(raw, &after) != nil || after != nil && *after == "") {
					apiError(w, 400, "after")
					return
				}
				edit, err := moveTodayTasks(r.Context(), db, group, ids, after, requestTime(r))
				switch {
				case errors.Is(err, errTodayManual), errors.Is(err, errTodayMoved), errors.Is(err, errTodayDestination):
					apiError(w, 400, err.Error())
				case err != nil:
					apiError(w, 500, "could not reorder Today tasks")
				default:
					if edit.written != "" {
						pushEdit(cookie.Value, []taskEdit{edit})
					}
					apiJSON(w, 200, map[string]bool{"ok": true})
				}
			case "moveToList", "moveToProject":
				var id, target string
				if json.Unmarshal(fields["id"], &id) != nil || id == "" || len(id) > 200 {
					apiError(w, 400, errInvalidTaskID.Error())
					return
				}
				key := "list"
				intoProject := op == "moveToProject"
				if intoProject {
					key = "project"
				}
				if json.Unmarshal(fields[key], &target) != nil || target == "" {
					apiError(w, 400, "missing "+key)
					return
				}
				edits, err := moveTask(r.Context(), db, id, target, intoProject, time.Now())
				switch {
				case errors.Is(err, errMoveSubtask), errors.Is(err, errMoveTarget), errors.Is(err, errMoveChildren), errors.Is(err, errMoveCycle):
					apiError(w, 400, err.Error())
				case errors.Is(err, sql.ErrNoRows):
					apiError(w, 404, "move target not found")
				case err != nil:
					apiError(w, 500, "could not move task")
				default:
					if len(edits) != 0 {
						pushEdit(cookie.Value, edits)
					}
					apiJSON(w, 200, map[string]bool{"ok": true})
				}
			case "complete", "wontDo", "reopen", "undoClose":
				var id string
				if json.Unmarshal(fields["id"], &id) != nil || id == "" || len(id) > 200 {
					apiError(w, 400, errInvalidTaskID.Error())
					return
				}
				task, edits, err := changeTaskCompletion(r.Context(), db, id, op, requestTime(r))
				switch {
				case errors.Is(err, sql.ErrNoRows):
					apiError(w, 404, "task "+id)
				case errors.Is(err, errOccurrenceUndo):
					apiError(w, 400, err.Error())
				case err != nil:
					apiError(w, 500, "could not update completion")
				default:
					if len(edits) != 0 {
						pushEdit(cookie.Value, edits)
					}
					if op == "reopen" || op == "undoClose" {
						apiJSON(w, 200, map[string]bool{"ok": true})
					} else {
						apiJSON(w, 200, task)
					}
				}
			case "undo":
				changed := 0
				if len(stack) != 0 {
					moved, err := undoTaskEdits(r.Context(), db, stack[len(stack)-1], time.Now())
					if err != nil {
						apiError(w, 500, "could not undo task edit")
						return
					}
					history[cookie.Value] = slices.Delete(stack, len(stack)-1, len(stack))
					if moved != nil {
						changed = 1
						for _, actions := range history {
							for _, steps := range actions {
								for i := range steps {
									step := &steps[i]
									if stamp := moved[[3]string{step.id, step.field, step.written}]; stamp != "" {
										step.written = stamp
									}
								}
							}
						}
					}
				}
				apiJSON(w, 200, map[string]int{"changed": changed})
			default:
				apiError(w, 501, "operation is not available in the Go server")
			}
		case r.Method == http.MethodPost && r.URL.Path == "/api/logout":
			mu.Lock()
			delete(sessions, cookie.Value)
			delete(history, cookie.Value)
			mu.Unlock()
			apiJSON(w, 200, map[string]bool{"ok": true})
		default:
			apiError(w, 404, "not found")
		}
	})
	return routes
}
