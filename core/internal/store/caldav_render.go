package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strconv"
	"time"
	"unicode/utf8"

	"github.com/juev/lists/core/internal/caldav"
	"github.com/juev/lists/core/internal/hlc"
	"github.com/juev/lists/core/internal/registers"
)

func renderCalDAVTask(ctx context.Context, db *sql.DB, uid, previous string, now time.Time) (string, error) {
	var base *caldav.Component
	if previous != "" {
		var err error
		base, err = caldav.ParseCalendar(previous)
		if err != nil {
			return "", err
		}
	}
	tx, err := db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	fields, err := loadFields(ctx, tx, "task", uid)
	if err != nil {
		return "", err
	}
	if len(fields) == 0 {
		return "", sql.ErrNoRows
	}
	var attachments bool
	if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM attachments WHERE task_id=?)`, uid).Scan(&attachments); err != nil {
		return "", err
	}
	if base != nil {
		if remote := caldav.ReadTask(base, now.Location()); remote != nil && remote.State != nil {
			attachments = attachments || len(remote.State.Attachments) != 0
		}
	}
	if attachments {
		return "", errors.New("CalDAV preview will not replace attachment state")
	}
	state := caldav.TaskState{Fields: make(caldav.TaskRegisters, len(fields))}
	for name, field := range fields {
		raw := json.RawMessage(field.value)
		if !registers.ValidKey(name) || !hlc.Valid(field.stamp) || !utf8.Valid(raw) || !json.Valid(raw) {
			return "", errors.New("invalid local register in CalDAV task")
		}
		state.Fields[name] = [2]json.RawMessage{raw, json.RawMessage(strconv.Quote(field.stamp))}
	}
	calendar, err := caldav.RenderTask(uid, state, base, now)
	if err != nil {
		return "", err
	}
	return caldav.SerializeCalendar(calendar)
}
