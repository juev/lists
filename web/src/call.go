package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/juev/lists/core"
)

func writableCalls(db *sql.DB) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Values("X-Lists") == nil {
			authError(w, http.StatusBadRequest, "missing X-Lists header")
			return
		}
		history, ok := r.Context().Value(sessionHistoryKey{}).(*core.ActionHistory)
		if !ok {
			authError(w, http.StatusUnauthorized, "login required")
			return
		}
		const maxCallBody = 64 << 20
		body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxCallBody))
		if err != nil {
			var tooLarge *http.MaxBytesError
			if errors.As(err, &tooLarge) {
				authError(w, http.StatusRequestEntityTooLarge, "too large")
			} else {
				authError(w, http.StatusBadRequest, "could not read request")
			}
			return
		}
		var call struct{ Op, ID, Value *string }
		if !utf8.Valid(body) || json.Unmarshal(body, &call) != nil || call.Op == nil {
			authError(w, http.StatusBadRequest, "invalid: missing or invalid op")
			return
		}
		now := time.Now()
		ctx := r.Context()
		switch *call.Op {
		case "setTitle":
			if call.ID == nil || call.Value == nil {
				field := "value"
				if call.ID == nil {
					field = "id"
				}
				authError(w, http.StatusBadRequest, "invalid: missing "+field)
				return
			}
			if strings.TrimSpace(*call.Value) == "" {
				authError(w, http.StatusBadRequest, "invalid: title is empty")
				return
			}
			err := core.RenameTask(history.ForActor(ctx, ""), db, *call.ID, *call.Value, now)
			if errors.Is(err, sql.ErrNoRows) {
				authError(w, http.StatusNotFound, "not found: task "+*call.ID)
				return
			}
			if err != nil {
				authError(w, http.StatusInternalServerError, "could not set title")
				return
			}
			jsonReply(w, http.StatusOK, map[string]bool{"ok": true})
		case "undo":
			count, err := history.Undo(ctx, "", now)
			if err != nil {
				authError(w, http.StatusInternalServerError, "could not undo edit")
				return
			}
			jsonReply(w, http.StatusOK, map[string]int{"changed": count})
		default:
			authError(w, http.StatusBadRequest, "invalid: unknown operation "+*call.Op)
		}
	}
}
