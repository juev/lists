// Package core exposes the cgo-free Lists store to its application frontends.
package core

import (
	"context"
	"database/sql"
	"errors"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/juev/lists/core/internal/store"
	"github.com/ncruces/go-sqlite3"
	"github.com/ncruces/go-sqlite3/driver"
	"golang.org/x/text/collate"
	"golang.org/x/text/language"
)

func InitializeDatabase(ctx context.Context, dir string, now time.Time) error {
	return store.Initialize(ctx, dir, now)
}

func MigrateDatabase(ctx context.Context, db *sql.DB, root *os.Root, now time.Time) error {
	return store.Migrate(ctx, db, root, now)
}

func OpenDatabase(dir, mode string) (*sql.DB, error) {
	if mode != "ro" && mode != "rw" {
		return nil, errors.New("invalid database mode")
	}
	path, err := filepath.Abs(filepath.Join(dir, "lists.sqlite"))
	if err != nil {
		return nil, err
	}
	dsn := url.URL{Scheme: "file", Path: path, RawQuery: "mode=" + mode}
	return driver.Open(dsn.String(), func(conn *sqlite3.Conn) error {
		return conn.CreateCollation("lists_title", collate.New(language.Und, collate.IgnoreCase).Compare)
	})
}

var ErrBadScope = errors.New("bad scope")
var ErrTaskDate = store.ErrTaskDate
var ErrSubtaskField = store.ErrSubtaskField
var ErrTaskTag = store.ErrTaskTag
var ErrTaskRepeat = store.ErrTaskRepeat
var ErrTaskTitle = store.ErrTaskTitle
var ErrTaskDepth = store.ErrTaskDepth
var ErrMove = store.ErrMove
var ErrListName = store.ErrListName
var ErrListSort = store.ErrListSort
var ErrDeleteInbox = store.ErrDeleteInbox
var ErrFilterName = store.ErrFilterName
var ErrFilterSpec = store.ErrFilterSpec
var ErrFileLimit = store.ErrFileLimit
var ErrTaskLimit = store.ErrTaskLimit
var ErrExportList = store.ErrExportList
var ErrOccurrenceCannotReopen = store.ErrOccurrenceCannotReopen

type ActionHistory = store.History

func CreateList(ctx context.Context, db *sql.DB, name string, now time.Time) (map[string]any, error) {
	_, list, err := store.CreateList(ctx, db, name, now)
	return list, err
}

func SetListField(ctx context.Context, db *sql.DB, id, field, value string, now time.Time) error {
	return store.SetListField(ctx, db, id, field, value, now)
}

func DeleteList(ctx context.Context, db *sql.DB, id string, now time.Time) error {
	return store.DeleteList(ctx, db, id, now)
}

func SetTodaySort(ctx context.Context, db *sql.DB, value string, now time.Time) error {
	return store.SetTodaySort(ctx, db, value, now)
}

func SetKeepDone(ctx context.Context, db *sql.DB, seconds uint64, day bool, now time.Time) error {
	return store.SetKeepDone(ctx, db, seconds, day, now)
}

func RemoveAttachment(ctx context.Context, db *sql.DB, id string, now time.Time) error {
	return store.RemoveAttachment(ctx, db, id, now)
}

func SaveFilter(ctx context.Context, db *sql.DB, id, name, spec string, now time.Time) (string, error) {
	return store.SaveFilter(ctx, db, id, name, spec, now)
}

func DeleteFilter(ctx context.Context, db *sql.DB, id string, now time.Time) error {
	return store.DeleteFilter(ctx, db, id, now)
}

func CreateChild(ctx context.Context, db *sql.DB, parent, title string, now time.Time) (store.OpenTask, error) {
	return store.CreateChild(ctx, db, parent, title, now)
}

func QuickAdd(ctx context.Context, db *sql.DB, list, text string, now time.Time) (store.OpenTask, error) {
	return store.QuickAdd(ctx, db, list, text, true, now)
}

func QuickAddUnder(ctx context.Context, db *sql.DB, parent, text string, now time.Time) (store.OpenTask, error) {
	return store.QuickAddUnder(ctx, db, parent, text, now)
}

func NewHistory(db *sql.DB) *ActionHistory { return store.NewHistory(db) }

func RenameTask(ctx context.Context, db *sql.DB, id, title string, now time.Time) error {
	return store.RenameTask(ctx, db, id, title, now)
}

func SetTaskNotes(ctx context.Context, db *sql.DB, id, notes string, now time.Time) error {
	return store.SetTaskNotes(ctx, db, id, notes, now)
}

func SetTaskDate(ctx context.Context, db *sql.DB, id, field, value string, now time.Time) error {
	return store.SetTaskDate(ctx, db, id, field, value, now)
}

func SetTaskPriority(ctx context.Context, db *sql.DB, id string, priority int, now time.Time) error {
	return store.SetTaskPriority(ctx, db, id, priority, now)
}

func SetTaskTag(ctx context.Context, db *sql.DB, id, tag string, add bool, now time.Time) error {
	return store.SetTaskTag(ctx, db, id, tag, add, now)
}

func SetTaskRepeat(ctx context.Context, db *sql.DB, id, raw string, now time.Time) error {
	return store.SetTaskRepeat(ctx, db, id, raw, now)
}

func SetTaskDeleted(ctx context.Context, db *sql.DB, id string, deleted bool, now time.Time) error {
	return store.SetTaskDeleted(ctx, db, id, deleted, now)
}

func EmptyTrash(ctx context.Context, db *sql.DB, now time.Time) (int, error) {
	return store.EmptyTrash(ctx, db, now)
}

func ClearCompleted(ctx context.Context, db *sql.DB, before *string, now time.Time) (int, error) {
	return store.ClearCompleted(ctx, db, before, now)
}

func MoveTaskToEnd(ctx context.Context, db *sql.DB, id, list, parent string, now time.Time) error {
	return store.MoveTaskToEnd(ctx, db, id, list, parent, now)
}

func CompleteTask(ctx context.Context, db *sql.DB, id string, wont bool, now time.Time) (store.OpenTask, error) {
	return store.CompleteTask(ctx, db, id, wont, now)
}

func UndoCloseTask(ctx context.Context, db *sql.DB, id string, now time.Time) error {
	return store.UndoCloseTask(ctx, db, id, now)
}

func ReopenTask(ctx context.Context, db *sql.DB, id string, now time.Time) error {
	return store.ReopenTask(ctx, db, id, now)
}

func ReadOverview(ctx context.Context, db *sql.DB, root *os.Root, now time.Time) (map[string]any, error) {
	return store.ReadOverview(ctx, db, root, now)
}

func ReadTaskDetail(ctx context.Context, db *sql.DB, root *os.Root, id string) (store.TaskDetail, error) {
	return store.ReadTaskDetail(ctx, db, root, id)
}

func OpenAttachment(ctx context.Context, db *sql.DB, root *os.Root, task, id string) (store.Attachment, *os.File, error) {
	return store.OpenAttachment(ctx, db, root, task, id)
}

func AddAttachmentStream(ctx context.Context, db *sql.DB, root *os.Root, task, name string, body io.Reader, length int64, now time.Time) (store.Attachment, error) {
	return store.AddAttachmentStream(ctx, db, root, task, name, body, length, now)
}

func ImportFile(ctx context.Context, db *sql.DB, root *os.Root, name string, data []byte, now time.Time) (store.ImportReport, error) {
	return store.ImportFile(ctx, db, root, name, data, now)
}

func ExportJSON(ctx context.Context, db *sql.DB, root *os.Root, out io.Writer, list string, now time.Time) error {
	return store.ExportJSON(ctx, db, root, out, list, now)
}

func ExportMarkdown(ctx context.Context, db *sql.DB, out io.Writer, list string, now time.Time) error {
	return store.ExportMarkdown(ctx, db, out, list, now)
}

func DueNotifications(ctx context.Context, db *sql.DB, since, until time.Time, leads []uint, allDay, summary *string) ([]store.Notification, error) {
	return store.DueNotifications(ctx, db, since, until, leads, allDay, summary)
}

func Tasks(ctx context.Context, db *sql.DB, scope string, now time.Time) ([]store.OpenTask, error) {
	switch scope {
	case "inbox":
		return store.ListTasks(ctx, db, now, "inbox")
	case "today":
		return store.TodayTasks(ctx, db, now)
	case "all":
		return store.AllTasks(ctx, db, now)
	case "completed", "wontdo":
		return store.CompletedTasks(ctx, db, scope == "wontdo")
	case "trash":
		return store.TrashTasks(ctx, db)
	case "upcoming":
		return store.UpcomingTasks(ctx, db, now)
	}
	if kind, id, ok := strings.Cut(scope, ":"); ok {
		switch kind {
		case "list":
			return store.ListTasks(ctx, db, now, id)
		case "tag":
			return store.TagTasks(ctx, db, now, id)
		case "search":
			return store.SearchTasks(ctx, db, id)
		case "project":
			return store.ProjectTasks(ctx, db, now, id)
		case "filter":
			return store.FilterTasks(ctx, db, now, id)
		}
	}
	return nil, ErrBadScope
}
