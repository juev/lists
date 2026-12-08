package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"strconv"
	"strings"
	"unicode"

	"github.com/juev/lists/core"
)

func uploadAttachment(w http.ResponseWriter, r *http.Request, db *sql.DB, root *os.Root) {
	ctx := r.Context()
	history, ok := ctx.Value(sessionHistoryKey{}).(*core.ActionHistory)
	if !ok {
		authError(w, http.StatusUnauthorized, "login required")
		return
	}
	if r.Header.Get("X-Lists") == "" {
		authError(w, http.StatusBadRequest, "missing X-Lists header")
		return
	}
	q := r.URL.Query()
	task := q.Get("task")
	name := strings.NewReplacer("/", "_", "\\", "_").Replace(q.Get("name"))
	if strings.TrimSpace(name) == "" {
		name = "file"
	}
	a, err := core.AddAttachmentStream(history.ForActor(ctx, ""), db, root, task, name, r.Body, r.ContentLength, browserNow(r))
	switch {
	case err == nil:
		jsonReply(w, http.StatusOK, map[string]any{"id": a.ID, "name": a.Name, "mime": a.MIME, "size": a.Size, "present": a.Present, "preview": attachmentPreview(a.MIME)})
	case errors.Is(err, core.ErrFileLimit):
		authError(w, http.StatusRequestEntityTooLarge, "too large: this server takes smaller files")
	case errors.Is(err, core.ErrTaskLimit):
		authError(w, http.StatusRequestEntityTooLarge, "too large: "+err.Error())
	case errors.Is(err, core.ErrSubtaskField):
		authError(w, http.StatusBadRequest, "invalid: "+err.Error())
	case errors.Is(err, io.ErrUnexpectedEOF):
		authError(w, http.StatusBadRequest, "could not read upload")
	case errors.Is(err, sql.ErrNoRows):
		authError(w, http.StatusNotFound, "not found: task "+task)
	default:
		authError(w, http.StatusInternalServerError, "could not save attachment")
	}
}

func serveAttachment(w http.ResponseWriter, r *http.Request, db *sql.DB, root *os.Root) {
	fail := func(status int, message string) {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": message})
	}
	q := r.URL.Query()
	a, file, err := core.OpenAttachment(r.Context(), db, root, q.Get("task"), q.Get("id"))
	if errors.Is(err, sql.ErrNoRows) || errors.Is(err, fs.ErrNotExist) || errors.Is(err, fs.ErrInvalid) {
		fail(http.StatusNotFound, "no such attachment")
		return
	}
	if err != nil {
		fail(http.StatusInternalServerError, "could not read attachment")
		return
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		fail(http.StatusInternalServerError, "could not read attachment")
		return
	}
	size := info.Size()
	start, length, status := attachmentRange(r.Header.Get("Range"), size)
	h := w.Header()
	h.Set("Accept-Ranges", "bytes")
	if status == http.StatusRequestedRangeNotSatisfiable {
		h.Set("Content-Range", fmt.Sprintf("bytes */%d", size))
		fail(status, "range not satisfiable")
		return
	}
	if status == http.StatusPartialContent {
		h.Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, start+length-1, size))
	}
	kind, disposition := "application/octet-stream", "attachment"
	if q.Has("view") && attachmentPreview(a.MIME) != nil {
		kind, disposition = a.MIME, "inline"
		h.Set("Content-Security-Policy", "default-src 'none'; sandbox")
	}
	h.Set("Content-Type", kind)
	h.Set("Content-Disposition", disposition+"; filename*=UTF-8''"+encodeAttachmentName(a.Name))
	h.Set("Content-Length", strconv.FormatInt(length, 10))
	w.WriteHeader(status)
	if r.Method != http.MethodHead {
		_, _ = io.Copy(w, io.NewSectionReader(file, start, length))
	}
}

func attachmentRange(value string, size int64) (int64, int64, int) {
	spec, found := strings.CutPrefix(strings.TrimSpace(value), "bytes=")
	first, last, split := strings.Cut(spec, "-")
	if !found || !split || strings.Contains(spec, ",") {
		return 0, size, http.StatusOK
	}
	first, last = strings.TrimSpace(first), strings.TrimSpace(last)
	parse := func(s string) (uint64, error) { return strconv.ParseUint(strings.TrimPrefix(s, "+"), 10, 64) }
	n := uint64(size)
	var start, end uint64
	if n > 0 {
		end = n - 1
	}
	if first == "" {
		suffix, err := parse(last)
		if err != nil || suffix == 0 {
			return 0, size, http.StatusOK
		}
		start = n - min(n, suffix)
	} else {
		var err error
		start, err = parse(first)
		if err == nil && last != "" {
			end, err = parse(last)
		}
		if err != nil {
			return 0, size, http.StatusOK
		}
	}
	if start >= n || end < start {
		return 0, 0, http.StatusRequestedRangeNotSatisfiable
	}
	return int64(start), int64(min(end, n-1) - start + 1), http.StatusPartialContent
}

func encodeAttachmentName(name string) string {
	var out strings.Builder
	for _, c := range name {
		if unicode.IsControl(c) || c == '"' {
			continue
		}
		if c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '.' || c == '-' || c == '_' {
			out.WriteRune(c)
		} else {
			for _, b := range []byte(string(c)) {
				fmt.Fprintf(&out, "%%%02X", b)
			}
		}
	}
	return out.String()
}
