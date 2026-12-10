package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"

	"github.com/juev/lists/web/internal/caldav"
)

const calDAVMovePrefix = "go_caldav_move:"

var errCalDAVRetargetConflict = errors.New("pending CalDAV move could not verify the copies")

type calDAVMoveProblems string

func (p calDAVMoveProblems) Error() string { return string(p) }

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

func (s calDAVExchange) moveCopy(uid, href string, retarget bool) (calDAVObject, error) {
	object := calDAVObject{href: href}
	var owner string
	err := s.db.QueryRowContext(s.ctx, `SELECT uid,calendar,etag,raw,problem IS NOT NULL FROM caldav_items WHERE href=?`,
		href).Scan(&owner, &object.calendar, &object.etag, &object.raw, &object.problem)
	if err != nil {
		return object, err
	}
	if object.problem {
		err = caldav.ErrUnreadableObject
	} else if owner != uid {
		err = caldav.ErrConflict
	}
	if err != nil && retarget {
		err = fmt.Errorf("%w: %v", errCalDAVRetargetConflict, err)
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
	retarget := task.gone || calendar != move.Calendar
	source, err := s.moveCopy(task.id, move.Source, retarget)
	sourceMissing := errors.Is(err, sql.ErrNoRows)
	if err != nil && !sourceMissing {
		return false, err
	}
	target, err := s.moveCopy(task.id, move.Target, retarget)
	targetMissing := errors.Is(err, sql.ErrNoRows)
	if err != nil && !targetMissing {
		return false, err
	}
	if retarget && !sourceMissing && targetMissing {
		if _, err := s.db.ExecContext(s.ctx, `DELETE FROM meta WHERE key=?`, s.moveScope+task.id); err != nil {
			return false, err
		}
		return s.pushTask(task, calendar)
	}
	if sourceMissing && targetMissing {
		return false, errors.New("both copies of a pending CalDAV move disappeared")
	}
	if !sourceMissing && !caldav.StrongETag(source.etag) {
		if retarget {
			return false, fmt.Errorf("%w: the source has no strong ETag", errCalDAVRetargetConflict)
		}
		return false, errors.New("cannot complete a CalDAV move without a source version")
	}
	var sourceBody *caldav.Component
	if !sourceMissing {
		sourceBody, err = caldav.ParseCalendar(source.raw)
		if err != nil {
			if retarget {
				err = fmt.Errorf("%w: the source is unreadable", errCalDAVRetargetConflict)
			}
			return false, err
		}
	}
	var wrote bool
	if !retarget {
		if targetMissing {
			target = calDAVObject{href: move.Target, calendar: move.Calendar}
		}
		wrote, err = s.writeTask(task, target, sourceBody)
		if err != nil {
			return wrote, err
		}
	}
	if !sourceMissing || retarget {
		// Confirm the previously published destination before removing the source.
		// If the task moved again, do not publish its new location at the old destination.
		if err := s.confirmMovedObject(task, move.Target, sourceBody, retarget); err != nil {
			return wrote, err
		}
	}
	if !sourceMissing {
		deleted, err := s.deleteCalDAVObject(source)
		if err != nil {
			if retarget && errors.Is(err, caldav.ErrConflict) {
				err = fmt.Errorf("%w: the source changed", errCalDAVRetargetConflict)
			}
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
	if err := tx.Commit(); err != nil {
		return wrote, err
	}
	if retarget {
		next, err := s.pushTask(task, calendar)
		return wrote || next, err
	}
	return wrote, nil
}

func (s calDAVExchange) confirmMovedObject(task calDAVTask, href string, source *caldav.Component, retarget bool) error {
	object, err := s.moveCopy(task.id, href, retarget)
	if err != nil {
		return err
	}
	body, _, err := caldav.GetObject(s.ctx, s.address, s.user, s.password, href)
	if err != nil {
		if retarget && (errors.Is(err, fs.ErrNotExist) || errors.Is(err, caldav.ErrUnreadableObject)) {
			return fmt.Errorf("%w: the destination became missing or unreadable", errCalDAVRetargetConflict)
		}
		if errors.Is(err, fs.ErrNotExist) {
			return errors.New("the new CalDAV VTODO disappeared before the move was confirmed")
		}
		return err
	}
	expected, err := caldav.ParseCalendar(object.raw)
	if err != nil {
		if retarget {
			return fmt.Errorf("%w: the cached destination is unreadable", errCalDAVRetargetConflict)
		}
		return err
	}
	current, err := caldav.ParseCalendar(body)
	if err != nil {
		if retarget {
			return fmt.Errorf("%w: the destination is unreadable", errCalDAVRetargetConflict)
		}
		return err
	}
	if caldav.Fingerprint(expected) != caldav.Fingerprint(current) {
		if retarget {
			return fmt.Errorf("%w: the destination changed", errCalDAVRetargetConflict)
		}
		return caldav.ErrConflict
	}
	if source == nil {
		return nil
	}
	// If both copies exist, rendering incorporates the shared fields. Any
	// remaining difference may be a foreign property that only the source has.
	render := func(base *caldav.Component) (*caldav.Component, error) {
		if task.gone {
			// A trashed task has no live state to render. Neutralize the managed
			// fields on both copies, but compare foreign properties and inline bytes.
			return caldav.RenderTask(task.id, caldav.TaskState{}, base, s.now, caldav.AttachmentBlobs(base))
		}
		return s.renderTask(task, base)
	}
	if retarget {
		current, err = render(current)
		if err != nil {
			return err
		}
	}
	rendered, err := render(source)
	if err != nil {
		return err
	}
	if caldav.Fingerprint(rendered) != caldav.Fingerprint(current) {
		if retarget {
			return fmt.Errorf("%w: copies differ; kept both", errCalDAVRetargetConflict)
		}
		return errors.New("CalDAV move copies differ after merging; kept the source")
	}
	return nil
}
