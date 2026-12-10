package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/juev/lists/web/internal/store"
)

func serveAttachment(w http.ResponseWriter, r *http.Request, db *sql.DB, dir string, exchange *webSyncRuntime) {
	root, err := os.OpenRoot(dir)
	if err != nil {
		apiError(w, 500, "could not read attachment")
		return
	}
	defer root.Close()
	q := r.URL.Query()
	task, id := q.Get("task"), q.Get("id")
	a, file, err := store.OpenAttachment(r.Context(), db, root, task, id)
	if errors.Is(err, fs.ErrNotExist) && exchange.canFetchAttachments() {
		deadline := time.Now().Add(webSyncRequestTimeout)
		controller := http.NewResponseController(w)
		if err := controller.SetWriteDeadline(deadline.Add(serverWriteTimeout)); err != nil && !errors.Is(err, http.ErrNotSupported) {
			apiError(w, 500, "could not set attachment response deadline")
			return
		}
		ctx, cancel := context.WithDeadline(r.Context(), deadline)
		fetchErr := exchange.fetchAttachment(ctx, a.Digest())
		cancel()
		if fetchErr != nil {
			message := "could not download attachment from storage"
			switch {
			case errors.Is(fetchErr, fs.ErrNotExist):
				message = "the content of this attachment has not reached the storage yet"
			case errors.Is(fetchErr, errSyncBlobHash):
				message = "the content in the storage does not match its hash"
			}
			apiError(w, http.StatusBadGateway, message)
			return
		}
		// The task or attachment may have changed while we read the storage.
		// Reopen by task and attachment ID and use the normal response path.
		a, file, err = store.OpenAttachment(r.Context(), db, root, task, id)
	}
	if errors.Is(err, sql.ErrNoRows) || errors.Is(err, fs.ErrNotExist) || errors.Is(err, fs.ErrInvalid) {
		apiError(w, http.StatusNotFound, "no such attachment")
		return
	}
	if err != nil {
		apiError(w, http.StatusInternalServerError, "could not read attachment")
		return
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		apiError(w, http.StatusInternalServerError, "could not read attachment")
		return
	}
	size := info.Size()
	start, length, status := attachmentRange(r.Header.Get("Range"), size)
	h := w.Header()
	h.Set("Accept-Ranges", "bytes")
	if status == http.StatusRequestedRangeNotSatisfiable {
		h.Set("Content-Range", fmt.Sprintf("bytes */%d", size))
		apiError(w, status, "range not satisfiable")
		return
	}
	if status == http.StatusPartialContent {
		h.Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, start+length-1, size))
	}
	kind, disposition := "application/octet-stream", "attachment"
	if q.Has("view") {
		switch a.MIME {
		case "image/png", "image/jpeg", "image/gif", "image/webp", "application/pdf":
			kind, disposition = a.MIME, "inline"
			h.Set("Content-Security-Policy", "default-src 'none'; sandbox")
		}
	}
	h.Set("Content-Type", kind)
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("Cache-Control", "no-store")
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
