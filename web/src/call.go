package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"unicode/utf8"

	"github.com/juev/lists/core"
)

func writableCalls(db *sql.DB, syncPass func(context.Context) (core.SyncReport, error), syncFailure string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if missingWriteMarker(r) {
			authError(w, http.StatusBadRequest, "missing X-Lists header")
			return
		}
		history, ok := r.Context().Value(sessionHistoryKey{}).(*core.ActionHistory)
		if !ok {
			authError(w, http.StatusUnauthorized, "login required")
			return
		}
		body, ok := readRequestBody(w, r, maxRequestBody)
		if !ok {
			return
		}
		var call struct {
			Op, ID, Parent, Title, Text, Scope *string
			List, Project, Name, Before        *string
			Value, Spec                        json.RawMessage
		}
		if !utf8.Valid(body) || json.Unmarshal(body, &call) != nil || call.Op == nil {
			authError(w, http.StatusBadRequest, "invalid: missing or invalid op")
			return
		}
		now := browserNow(r)
		ctx := history.ForActor(r.Context(), "")
		op := *call.Op
		if op == "sync" {
			var report core.SyncReport
			if syncPass != nil {
				ctx, cancel := context.WithTimeout(r.Context(), 4*time.Second)
				defer cancel()
				var err error
				if report, err = syncPass(ctx); err != nil {
					authError(w, http.StatusBadGateway, syncFailure)
					return
				}
			}
			jsonReply(w, http.StatusOK, map[string]int{"pulled": report.Pulled, "pushed": report.Pushed})
			return
		}
		if op == "undo" {
			count, err := history.Undo(r.Context(), "", now)
			if err != nil {
				authError(w, http.StatusInternalServerError, "could not undo edit")
				return
			}
			jsonReply(w, http.StatusOK, map[string]int{"changed": count})
			return
		}
		if op == "addSubtask" {
			if call.Parent == nil || call.Title == nil {
				field := "title"
				if call.Parent == nil {
					field = "parent"
				}
				authError(w, http.StatusBadRequest, "invalid: missing "+field)
				return
			}
			call.ID = call.Parent
		}
		var underProject bool
		if op == "quickAdd" {
			if call.Text == nil {
				authError(w, http.StatusBadRequest, "invalid: missing text")
				return
			}
			scope := stringValue(call.Scope)
			if parent, ok := strings.CutPrefix(scope, "project:"); ok {
				underProject = true
				call.ID = &parent
			} else {
				list, named := strings.CutPrefix(scope, "list:")
				if named && list == "" {
					authError(w, http.StatusNotFound, "not found: list ")
					return
				}
				if !named {
					list = "inbox"
				}
				call.ID = &list
			}
		}
		switch op {
		case "createList", "emptyTrash", "clearCompleted", "createFilter", "setTodaySort", "setKeepDone":
		default:
			if call.ID == nil {
				authError(w, http.StatusBadRequest, "invalid: missing id")
				return
			}
		}
		id := stringValue(call.ID)
		kind := "task"
		var text *string
		_ = json.Unmarshal(call.Value, &text)
		var reply any = map[string]bool{"ok": true}
		var err error
		switch op {
		case "setTitle", "addTag", "removeTag":
			if text == nil {
				authError(w, http.StatusBadRequest, "invalid: missing value")
				return
			}
			if op != "setTitle" {
				err = core.SetTaskTag(ctx, db, id, *text, op == "addTag", now)
				break
			}
			if strings.TrimSpace(*text) == "" {
				authError(w, http.StatusBadRequest, "invalid: title is empty")
				return
			}
			err = core.RenameTask(ctx, db, id, *text, now)
		case "setNotes":
			err = core.SetTaskNotes(ctx, db, id, stringValue(text), now)
		case "setStart", "setDue", "setRemind":
			err = core.SetTaskDate(ctx, db, id, strings.ToLower(op[3:]), stringValue(text), now)
		case "setPriority":
			var priority int
			if json.Unmarshal(call.Value, &priority) != nil || priority < 1 || priority > 3 {
				priority = 0
			}
			err = core.SetTaskPriority(ctx, db, id, priority, now)
		case "setRepeat":
			raw := string(call.Value)
			if raw == "null" {
				raw = ""
			}
			err = core.SetTaskRepeat(ctx, db, id, raw, now)
		case "complete", "wontDo":
			reply, err = core.CompleteTask(ctx, db, id, op == "wontDo", now)
		case "addSubtask":
			reply, err = core.CreateChild(ctx, db, id, *call.Title, now)
		case "quickAdd":
			if underProject {
				reply, err = core.QuickAddUnder(ctx, db, id, *call.Text, now)
			} else {
				kind = "list"
				reply, err = core.QuickAdd(ctx, db, id, *call.Text, now)
			}
		case "undoClose":
			err = core.UndoCloseTask(ctx, db, id, now)
		case "reopen":
			err = core.ReopenTask(ctx, db, id, now)
		case "delete", "restore":
			err = core.SetTaskDeleted(ctx, db, id, op == "delete", now)
		case "emptyTrash", "clearCompleted":
			var removed int
			if op == "emptyTrash" {
				removed, err = core.EmptyTrash(ctx, db, now)
			} else {
				removed, err = core.ClearCompleted(ctx, db, call.Before, now)
			}
			reply = map[string]int{"removed": removed}
		case "moveToList", "moveToProject":
			var list, parent string
			if op == "moveToList" {
				list = stringValue(call.List)
			} else {
				parent = stringValue(call.Project)
			}
			if list == "" && parent == "" {
				authError(w, http.StatusBadRequest, "invalid: missing destination")
				return
			}
			err = core.MoveTaskToEnd(ctx, db, id, list, parent, now)
		case "createList":
			if call.Name == nil {
				authError(w, http.StatusBadRequest, "invalid: missing name")
				return
			}
			reply, err = core.CreateList(ctx, db, *call.Name, now)
		case "renameList", "setListColor", "setListSort":
			if text == nil && op != "setListColor" {
				authError(w, http.StatusBadRequest, "invalid: missing value")
				return
			}
			kind = "list"
			field := map[string]string{"renameList": "name", "setListColor": "color", "setListSort": "sort"}[op]
			value := stringValue(text)
			if field == "sort" {
				switch value {
				case "manual", "due", "priority", "title", "start":
				default:
					value = "manual"
				}
			}
			err = core.SetListField(ctx, db, id, field, value, now)
		case "deleteList":
			kind = "list"
			err = core.DeleteList(ctx, db, id, now)
		case "createFilter", "updateFilter":
			kind = "filter"
			if op == "createFilter" {
				id = ""
			} else if id == "" {
				authError(w, http.StatusNotFound, "not found: filter ")
				return
			}
			var saved string
			saved, err = core.SaveFilter(ctx, db, id, stringValue(call.Name), string(call.Spec), now)
			if op == "createFilter" {
				reply = map[string]string{"id": saved}
			}
		case "deleteFilter":
			kind = "filter"
			err = core.DeleteFilter(ctx, db, id, now)
		case "removeAttachment":
			kind = "attachment"
			err = core.RemoveAttachment(ctx, db, id, now)
		case "setTodaySort":
			err = core.SetTodaySort(ctx, db, stringValue(text), now)
		case "setKeepDone":
			if stringValue(text) == "day" {
				err = core.SetKeepDone(ctx, db, 0, true, now)
				break
			}
			var seconds *uint64
			if json.Unmarshal(call.Value, &seconds) != nil || seconds == nil {
				authError(w, http.StatusBadRequest, "invalid: value")
				return
			}
			err = core.SetKeepDone(ctx, db, *seconds, false, now)
		default:
			authError(w, http.StatusBadRequest, "invalid: unknown operation "+op)
			return
		}
		switch {
		case err == nil:
			jsonReply(w, http.StatusOK, reply)
		case errors.Is(err, sql.ErrNoRows):
			authError(w, http.StatusNotFound, "not found: "+kind+" "+id)
		case errors.Is(err, core.ErrTaskDate), errors.Is(err, core.ErrSubtaskField), errors.Is(err, core.ErrTaskTag),
			errors.Is(err, core.ErrTaskRepeat), errors.Is(err, core.ErrOccurrenceCannotReopen),
			errors.Is(err, core.ErrTaskTitle), errors.Is(err, core.ErrTaskDepth), errors.Is(err, core.ErrMove),
			errors.Is(err, core.ErrListName), errors.Is(err, core.ErrDeleteInbox), errors.Is(err, core.ErrListSort),
			errors.Is(err, core.ErrFilterName), errors.Is(err, core.ErrFilterSpec):
			authError(w, http.StatusBadRequest, "invalid: "+err.Error())
		default:
			authError(w, http.StatusInternalServerError, "could not edit task")
		}
	}
}

func stringValue(value *string) string {
	if value != nil {
		return *value
	}
	return ""
}
