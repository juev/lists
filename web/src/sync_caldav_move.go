package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"io/fs"

	"github.com/juev/lists/web/internal/caldav"
)

const calDAVMovePrefix = "go_caldav_move:"

type calDAVMove struct {
	Source, Target, Calendar string
}

func (s calDAVExchange) pendingMove(uid string) (*calDAVMove, error) {
	var raw string
	err := s.db.QueryRowContext(s.ctx, `SELECT value FROM meta WHERE key=?`, s.moveScope+uid).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var move calDAVMove
	if err := json.Unmarshal([]byte(raw), &move); err != nil {
		return nil, err
	}
	if move.Source == "" || move.Source == move.Target || move.Target != move.Calendar+calDAVObjectName(uid) {
		return nil, errors.New("invalid pending CalDAV move")
	}
	return &move, nil
}

func (s calDAVExchange) objectAt(uid, href string) (calDAVObject, error) {
	object := calDAVObject{href: href}
	var owner string
	err := s.db.QueryRowContext(s.ctx, `SELECT uid,calendar,etag,raw,problem IS NOT NULL FROM caldav_items WHERE href=?`,
		href).Scan(&owner, &object.calendar, &object.etag, &object.raw, &object.problem)
	if err == nil && owner != uid {
		return calDAVObject{}, caldav.ErrConflict
	}
	return object, err
}

func (s calDAVExchange) startMove(task calDAVTask, calendar string, source calDAVObject) (bool, error) {
	if !caldav.StrongETag(source.etag) || source.raw == "" {
		return false, errors.New("cannot move a CalDAV object without its body and version")
	}
	move := calDAVMove{Source: source.href, Target: calendar + calDAVObjectName(task.id), Calendar: calendar}
	raw, err := json.Marshal(move)
	if err != nil {
		return false, err
	}
	if _, err := s.db.ExecContext(s.ctx, `INSERT INTO meta(key,value) VALUES (?,?)`, s.moveScope+task.id, string(raw)); err != nil {
		return false, err
	}
	return s.finishMove(task, calendar, move)
}

func (s calDAVExchange) finishMove(task calDAVTask, calendar string, move calDAVMove) (bool, error) {
	source, err := s.objectAt(task.id, move.Source)
	sourceMissing := errors.Is(err, sql.ErrNoRows)
	if err != nil && !sourceMissing {
		return false, err
	}
	target, err := s.objectAt(task.id, move.Target)
	targetMissing := errors.Is(err, sql.ErrNoRows)
	if err != nil && !targetMissing {
		return false, err
	}
	if task.gone || calendar != move.Calendar {
		// shortcut: once a copy exists, finish the previous move before retargeting it.
		if !sourceMissing && targetMissing {
			if _, err := s.db.ExecContext(s.ctx, `DELETE FROM meta WHERE key=?`, s.moveScope+task.id); err != nil {
				return false, err
			}
			return s.pushTask(task, calendar)
		}
		return false, errors.New("task changed destination while its CalDAV move was pending")
	}
	if sourceMissing && targetMissing {
		return false, errors.New("both copies of a pending CalDAV move disappeared")
	}
	if source.problem || target.problem {
		return false, errors.New("cannot move an unreadable CalDAV VTODO")
	}
	if !sourceMissing && !caldav.StrongETag(source.etag) {
		return false, errors.New("cannot complete a CalDAV move without a source version")
	}
	var sourceBody *caldav.Component
	if !sourceMissing {
		sourceBody, err = caldav.ParseCalendar(source.raw)
		if err != nil {
			return false, err
		}
	}
	if targetMissing {
		target = calDAVObject{href: move.Target, calendar: move.Calendar}
	}
	wrote, err := s.writeTask(task, target, sourceBody)
	if err != nil {
		return wrote, err
	}
	if !sourceMissing {
		// A stored destination (including a retry after a lost reply) must be
		// confirmed before deleting the original version.
		if err := s.confirmMovedObject(task, move.Target, sourceBody); err != nil {
			return wrote, err
		}
		deleted, err := caldav.DeleteObject(s.ctx, s.address, s.user, s.password, move.Source, source.etag)
		if err != nil {
			return wrote, err
		}
		wrote = wrote || deleted
	}
	tx, err := s.db.BeginTx(s.ctx, nil)
	if err != nil {
		return wrote, err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(s.ctx, `DELETE FROM caldav_items WHERE href=? AND uid=?`, move.Source, task.id); err != nil {
		return wrote, err
	}
	if _, err := tx.ExecContext(s.ctx, `DELETE FROM meta WHERE key=?`, s.moveScope+task.id); err != nil {
		return wrote, err
	}
	return wrote, tx.Commit()
}

func (s calDAVExchange) confirmMovedObject(task calDAVTask, href string, source *caldav.Component) error {
	object, err := s.objectAt(task.id, href)
	if err != nil {
		return err
	}
	body, _, err := caldav.GetObject(s.ctx, s.address, s.user, s.password, href)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return errors.New("the new CalDAV VTODO disappeared before the move was confirmed")
		}
		return err
	}
	expected, err := caldav.ParseCalendar(object.raw)
	if err != nil {
		return err
	}
	current, err := caldav.ParseCalendar(body)
	if err != nil {
		return err
	}
	if caldav.Fingerprint(expected) != caldav.Fingerprint(current) {
		return caldav.ErrConflict
	}
	// If both copies exist, rendering incorporates the shared fields. Any
	// remaining difference may be a foreign property that only the source has.
	rendered, err := s.renderTask(task, source)
	if err != nil {
		return err
	}
	if caldav.Fingerprint(rendered) != caldav.Fingerprint(current) {
		return errors.New("CalDAV move copies differ after merging; kept the source")
	}
	return nil
}
