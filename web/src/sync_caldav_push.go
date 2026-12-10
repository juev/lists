package main

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"io/fs"

	"github.com/juev/lists/web/internal/caldav"
	"github.com/juev/lists/web/internal/hlc"
	"github.com/juev/lists/web/internal/store"
)

func (s calDAVExchange) pushTask(task calDAVTask, calendar string) (bool, error) {
	var href, oldCalendar, etag, raw string
	var problem bool
	err := s.db.QueryRowContext(s.ctx, `SELECT href,calendar,etag,raw,problem IS NOT NULL FROM caldav_items WHERE uid=?
		ORDER BY calendar=? DESC,href LIMIT 1`, task.id, calendar).Scan(&href, &oldCalendar, &etag, &raw, &problem)
	if errors.Is(err, sql.ErrNoRows) {
		if task.gone {
			return false, nil
		}
		href = calendar + calDAVObjectName(task.id)
	} else if err != nil {
		return false, err
	} else if problem || (!task.gone && oldCalendar != calendar) {
		// Keep unreadable objects and tasks moved to another calendar in place.
		return false, nil
	}
	if task.gone {
		deleted, err := caldav.DeleteObject(s.ctx, s.address, s.user, s.password, href, etag)
		if err == nil {
			_, err = s.db.ExecContext(s.ctx, `DELETE FROM caldav_items WHERE href=? AND etag=?`, href, etag)
		}
		return deleted, err
	}
	for attempt := range 2 {
		var before *caldav.Component
		if raw != "" {
			before, err = caldav.ParseCalendar(raw)
			if err != nil {
				return false, err
			}
		}
		next, err := s.renderTask(task.id, before)
		if err != nil {
			return false, err
		}
		if before != nil && caldav.Fingerprint(before) == caldav.Fingerprint(next) {
			return false, nil
		}
		if before != nil && etag == "" {
			return false, errors.New("cannot update a CalDAV object without its version")
		}
		body, err := caldav.SerializeCalendar(next)
		if err != nil {
			return false, err
		}
		version, err := caldav.PutObject(s.ctx, s.address, s.user, s.password, href, etag, body)
		if err == nil {
			tx, err := s.db.BeginTx(s.ctx, nil)
			if err != nil {
				return true, err
			}
			defer tx.Rollback()
			return true, s.saveObject(registerProjector{ctx: s.ctx, tx: tx}, calendar, href, task.id, version, body)
		}
		if !errors.Is(err, caldav.ErrConflict) || attempt != 0 {
			return false, err
		}
		raw, etag, err = caldav.GetObject(s.ctx, s.address, s.user, s.password, href)
		if err != nil {
			return false, err
		}
		fresh, err := caldav.ParseCalendar(raw)
		if err != nil || etag == "" {
			return false, caldav.ErrConflict
		}
		remote := caldav.ReadTask(fresh, s.now.Location())
		if remote == nil || remote.UID != task.id {
			return false, caldav.ErrConflict
		}
		if _, err := s.mergeObject(task.list, calendar, href, etag, raw, fresh, remote); err != nil {
			return false, err
		}
	}
	return false, caldav.ErrConflict
}

func (s calDAVExchange) renderTask(id string, before *caldav.Component) (*caldav.Component, error) {
	tx, err := s.db.BeginTx(s.ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	w := registerProjector{ctx: s.ctx, tx: tx}
	fields, err := w.registers("task", id)
	if err != nil {
		return nil, err
	}
	if len(fields.value) == 0 {
		return nil, sql.ErrNoRows
	}
	state := caldav.TaskState{Attachments: map[string]caldav.TaskRegisters{}}
	state.Fields, err = calDAVRegisters(fields)
	if err != nil {
		return nil, err
	}
	ids, err := (&importWriter{registerProjector: w}).strings(`SELECT id FROM attachments WHERE task_id=? ORDER BY sha256,id`, id)
	if err != nil {
		return nil, err
	}
	var wanted []string
	for _, attachment := range ids {
		fields, err := w.registers("attachment", attachment)
		if err != nil {
			return nil, err
		}
		state.Attachments[attachment], err = calDAVRegisters(fields)
		if err != nil {
			return nil, err
		}
		if digest := fields.text("sha256"); !fields.flag("deleted") && store.ValidBlobDigest(digest) {
			wanted = append(wanted, digest)
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	inline, err := s.inlineBlobs(wanted, caldav.AttachmentBlobs(before))
	if err != nil {
		return nil, err
	}
	return caldav.RenderTask(id, state, before, s.now, inline)
}

func calDAVRegisters(fields projectedFields) (caldav.TaskRegisters, error) {
	regs := make(caldav.TaskRegisters, len(fields.value))
	for name, value := range fields.value {
		stamp := fields.stamp[name]
		if len(name) == 0 || len(name) > maxRegisterKeyBytes || !hlc.Valid(stamp) || !json.Valid(value) {
			return nil, errors.New("invalid local register in CalDAV task")
		}
		regs[name] = [2]json.RawMessage{value, []byte(`"` + stamp + `"`)}
	}
	return regs, nil
}

func (s calDAVExchange) inlineBlobs(wanted []string, previous map[string][]byte) (map[string][]byte, error) {
	const fileLimit, taskLimit = 5 << 20, 20 << 20
	inline := map[string][]byte{}
	if len(wanted) == 0 {
		return inline, nil
	}
	blobs, err := attachmentBlobs(s.root)
	if err != nil {
		return nil, err
	}
	defer blobs.Close()
	room := taskLimit
	for _, digest := range wanted {
		if _, ok := inline[digest]; ok {
			continue
		}
		body := previous[digest]
		file, err := openPinnedRegular(blobs, digest)
		if err == nil {
			data, err := io.ReadAll(io.LimitReader(file, fileLimit+1))
			if err := errors.Join(err, file.Close()); err != nil {
				return nil, err
			}
			if len(data) <= fileLimit {
				sum := sha256.Sum256(data)
				if hex.EncodeToString(sum[:]) != digest {
					return nil, errors.New("local CalDAV attachment does not match its SHA-256")
				}
				body = data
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
