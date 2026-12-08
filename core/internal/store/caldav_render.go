package store

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"maps"
	"os"
	"slices"
	"strconv"
	"time"
	"unicode/utf8"

	"github.com/juev/lists/core/internal/caldav"
	"github.com/juev/lists/core/internal/hlc"
	"github.com/juev/lists/core/internal/registers"
)

func renderCalDAVTask(ctx context.Context, db *sql.DB, root *os.Root, uid, previous string, now time.Time) (string, error) {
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
	state := caldav.TaskState{Attachments: map[string]caldav.TaskRegisters{}}
	state.Fields, err = calDAVRegisters(fields)
	if err != nil {
		return "", err
	}
	ids, err := scanIDs(ctx, tx, `SELECT id FROM attachments WHERE task_id=? ORDER BY id`, uid)
	if err != nil {
		return "", err
	}
	if root == nil && len(ids) != 0 {
		return "", errors.New("missing local blob store for CalDAV attachment")
	}
	wanted := map[string]string{}
	for _, id := range ids {
		fields, err := loadFields(ctx, tx, "attachment", id)
		if err != nil {
			return "", err
		}
		state.Attachments[id], err = calDAVRegisters(fields)
		if err != nil {
			return "", err
		}
		if digest := fields.text("sha256"); !fields.flag("deleted") {
			if path, err := blobPath(digest); err == nil {
				wanted[digest] = path
			}
		}
	}
	if base != nil {
		if remote := caldav.ReadTask(base, now.Location()); remote != nil && remote.State != nil {
			for id := range remote.State.Attachments {
				if state.Attachments[id] == nil {
					return "", errors.New("CalDAV preview will not replace unknown attachment state")
				}
			}
		}
	}
	inline, err := calDAVInlineBlobs(root, wanted, caldav.AttachmentBlobs(base))
	if err != nil {
		return "", err
	}
	calendar, err := caldav.RenderTask(uid, state, base, now, inline)
	if err != nil {
		return "", err
	}
	return caldav.SerializeCalendar(calendar)
}

func calDAVRegisters(fields storedFields) (caldav.TaskRegisters, error) {
	out := make(caldav.TaskRegisters, len(fields))
	for name, field := range fields {
		raw := json.RawMessage(field.value)
		if !registers.ValidKey(name) || !hlc.Valid(field.stamp) || !utf8.Valid(raw) || !json.Valid(raw) {
			return nil, errors.New("invalid local register in CalDAV task")
		}
		out[name] = [2]json.RawMessage{raw, json.RawMessage(strconv.Quote(field.stamp))}
	}
	return out, nil
}

func calDAVInlineBlobs(root *os.Root, wanted map[string]string, previous map[string][]byte) (map[string][]byte, error) {
	const fileLimit, taskLimit = 5 << 20, 20 << 20
	room := taskLimit
	inline := map[string][]byte{}
	for _, digest := range slices.Sorted(maps.Keys(wanted)) {
		body := previous[digest]
		file, err := openBlob(root, wanted[digest])
		if err == nil {
			local, err := io.ReadAll(io.LimitReader(file, fileLimit+1))
			if err := errors.Join(err, file.Close()); err != nil {
				return nil, err
			}
			if len(local) <= fileLimit {
				hash := sha256.Sum256(local)
				if hex.EncodeToString(hash[:]) != digest {
					return nil, errors.New("local CalDAV attachment does not match its digest")
				}
				body = local
			}
		} else if !errors.Is(err, fs.ErrNotExist) {
			return nil, err
		}
		if body != nil && len(body) <= room {
			inline[digest] = body
			room -= len(body)
		}
	}
	return inline, nil
}
