// Package core exposes the cgo-free Lists store to its application frontends.
package core

import (
	"context"
	"database/sql"
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/juev/lists/core/internal/store"
	_ "github.com/ncruces/go-sqlite3/driver"
)

func OpenDatabase(dir, mode string) (*sql.DB, error) {
	if mode != "ro" && mode != "rw" {
		return nil, errors.New("invalid database mode")
	}
	path, err := filepath.Abs(filepath.Join(dir, "lists.sqlite"))
	if err != nil {
		return nil, err
	}
	dsn := url.URL{Scheme: "file", Path: path, RawQuery: "mode=" + mode}
	return sql.Open("sqlite3", dsn.String())
}

var ErrBadScope = errors.New("bad scope")

func ReadOverview(ctx context.Context, db *sql.DB, root *os.Root, now time.Time) (map[string]any, error) {
	return store.ReadOverview(ctx, db, root, now)
}

func ReadTaskDetail(ctx context.Context, db *sql.DB, root *os.Root, id string) (store.TaskDetail, error) {
	return store.ReadTaskDetail(ctx, db, root, id)
}

func OpenAttachment(ctx context.Context, db *sql.DB, root *os.Root, task, id string) (store.Attachment, *os.File, error) {
	return store.OpenAttachment(ctx, db, root, task, id)
}

func Tasks(ctx context.Context, db *sql.DB, scope string, now time.Time) ([]store.OpenTask, error) {
	switch scope {
	case "all":
		return store.AllTasks(ctx, db, now)
	case "completed", "wontdo":
		return store.CompletedTasks(ctx, db, scope == "wontdo")
	case "trash":
		return store.TrashTasks(ctx, db)
	case "upcoming":
		return store.UpcomingTasks(ctx, db, now)
	}
	if kind, id, ok := strings.Cut(scope, ":"); ok && id != "" {
		switch kind {
		case "project":
			return store.ProjectTasks(ctx, db, now, id)
		case "filter":
			return store.FilterTasks(ctx, db, now, id)
		}
	}
	return nil, ErrBadScope
}
