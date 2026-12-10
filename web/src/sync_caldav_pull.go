package main

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"slices"

	"github.com/juev/lists/web/internal/caldav"
)

type calDAVRead struct {
	tag, token string
	listed     map[string]bool // nil for a delta; unmentioned objects stay put
	removed    map[string]bool
}

type calDAVReadQueryer interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}

func (s calDAVExchange) pullCalendar(list string, calendar caldav.Calendar, previous calDAVCalendarMapping, retired bool, multiget *bool) (*calDAVRead, int, error) {
	versions, digest, unread, err := s.calendarObjectVersions(s.db, calendar.Href)
	if err != nil {
		return nil, 0, err
	}
	tag := calendar.Tag
	if tag == "" {
		tag = calendar.Token
	}
	trusted := previous.cache == s.calendarCheckpoint(previous.tag, previous.token, digest)
	if !trusted {
		previous.tag, previous.token = "", ""
	}
	if tag != "" && tag == previous.tag && calendar.Token == previous.token && !unread {
		return nil, 0, nil
	}
	read := &calDAVRead{tag: tag, token: calendar.Token, removed: map[string]bool{}}
	objects, err := s.getCalendarChanges(calendar, previous, unread, read)
	if err != nil {
		return nil, 0, err
	}
	var changed []caldav.ObjectRef
	for _, object := range objects {
		if read.listed != nil {
			read.listed[object.Href] = true
		}
		if object.ETag == "" || object.ETag != versions[object.Href] {
			changed = append(changed, object)
		}
	}

	var pulled int
	cacheChanged := false
	for batch := range slices.Chunk(changed, 20) {
		var fetched map[string]caldav.ObjectData
		if *multiget && len(batch) > 1 {
			fetched, err = caldav.Multiget(s.ctx, s.address, s.user, s.password, calendar.Href, batch)
			if err != nil || fetched == nil {
				if err := s.ctx.Err(); err != nil {
					return nil, pulled, err
				}
				*multiget = false
				fetched = nil
			}
		}
		for _, object := range batch {
			data, found := fetched[object.Href]
			var fetchErr error
			if !found || data.ETag == "" {
				data.Body, data.ETag, fetchErr = caldav.GetObject(s.ctx, s.address, s.user, s.password, object.Href)
				if errors.Is(fetchErr, fs.ErrNotExist) {
					read.removed[object.Href] = true
					read.tag, read.token = "", ""
					continue
				}
			}
			if fetchErr != nil && !errors.Is(fetchErr, caldav.ErrUnreadableObject) {
				return nil, pulled, fetchErr
			}
			if object.ETag != data.ETag {
				read.tag, read.token = "", ""
			}
			if !cacheChanged {
				// Bodies are merged in their own transactions. An interrupted
				// pass must not trust the checkpoint for the old cache contents.
				if err := s.invalidateCalendarRead(calendar.Href); err != nil {
					return nil, pulled, err
				}
				cacheChanged = true
			}
			count, err := s.applyCalDAVObject(list, calendar.Href, object.Href, data, fetchErr, retired)
			pulled += count
			if err != nil {
				return nil, pulled, err
			}
		}
	}
	return read, pulled, nil
}

func (s calDAVExchange) calendarObjectVersions(q calDAVReadQueryer, href string) (map[string]string, string, bool, error) {
	rows, err := q.QueryContext(s.ctx, `SELECT href,etag,uid FROM caldav_items WHERE calendar=? ORDER BY href`, href)
	if err != nil {
		return nil, "", false, err
	}
	defer rows.Close()
	versions := map[string]string{}
	hash := sha256.New()
	var unread bool
	for rows.Next() {
		var item, etag, uid string
		if err := rows.Scan(&item, &etag, &uid); err != nil {
			return nil, "", false, err
		}
		versions[item] = etag
		fmt.Fprintf(hash, "%d:%s%d:%s%d:%s", len(item), item, len(etag), etag, len(uid), uid)
		unread = unread || etag == ""
	}
	return versions, fmt.Sprintf("%x", hash.Sum(nil)), unread, rows.Err()
}

const calDAVReadKeyPrefix = "go_caldav_read:"

// Rust remembers only one href per UID. A Go checkpoint is usable only with
// the cache that Go fully reconciled, including any duplicate remote copies.
func (s calDAVExchange) calendarCheckpoint(tag, token, cacheDigest string) string {
	state := fmt.Sprintf("%s%d:%s%d:%s%s", s.moveScope, len(tag), tag, len(token), token, cacheDigest)
	return fmt.Sprintf("%x", sha256.Sum256([]byte(state)))
}

func (s calDAVExchange) getCalendarChanges(calendar caldav.Calendar, previous calDAVCalendarMapping, unread bool, read *calDAVRead) ([]caldav.ObjectRef, error) {
	if previous.token != "" && calendar.Token != "" && !unread {
		token, changed, removed, ok, err := caldav.SyncCollection(s.ctx, s.address, s.user, s.password, calendar.Href, previous.token)
		if err == nil && ok {
			if token != calendar.Token {
				read.tag = ""
			}
			read.token = token
			for _, href := range removed {
				read.removed[href] = true
			}
			return changed, nil
		}
		if err := s.ctx.Err(); err != nil {
			return nil, err
		}
	}
	listing, err := caldav.ListObjects(s.ctx, s.address, s.user, s.password, calendar.Href)
	if err != nil {
		return nil, err
	}
	if listing.Tag != read.tag || listing.Token != read.token {
		read.tag, read.token = "", ""
	}
	read.listed = make(map[string]bool, len(listing.Objects))
	return listing.Objects, nil
}

func (s calDAVExchange) applyCalDAVObject(list, calendar, href string, data caldav.ObjectData, fetchErr error, retired bool) (int, error) {
	parsed, parseErr := caldav.ParseCalendar(data.Body)
	if errors.Is(fetchErr, caldav.ErrUnreadableObject) {
		parseErr = fetchErr
	} else if fetchErr != nil {
		return 0, fetchErr
	}
	var task *caldav.RemoteTask
	if parseErr == nil {
		task = caldav.ReadTask(parsed, s.now.Location())
	}
	if task == nil || !validCalDAVUID(task.UID) {
		return 0, s.rememberUnreadable(calendar, href, data.ETag, parseErr != nil)
	}
	if retired {
		var known bool
		if err := s.db.QueryRowContext(s.ctx, `SELECT EXISTS(SELECT 1 FROM tasks WHERE id=? AND list_id=?)
			OR EXISTS(SELECT 1 FROM caldav_items WHERE href=? AND uid=?)`,
			task.UID, list, href, task.UID).Scan(&known); err != nil {
			return 0, err
		}
		if !known {
			// A foreign task added to a retired calendar stays on the server.
			// If it reused an href, discard the previous task's delete precondition.
			_, err := s.db.ExecContext(s.ctx, `INSERT INTO caldav_items(href,calendar,uid,etag,raw) VALUES(?,?,'',?,'')
				ON CONFLICT(href) DO UPDATE SET uid='',etag=excluded.etag,raw='',synced=NULL,problem=NULL`, href, calendar, data.ETag)
			return 0, err
		}
	}
	return s.mergeObject(list, calendar, href, data.ETag, data.Body, parsed, task)
}

func (s calDAVExchange) rememberUnreadable(calendar, href, etag string, invalid bool) error {
	var problem any
	if invalid {
		problem = "cannot read iCalendar body"
	}
	_, err := s.db.ExecContext(s.ctx, `INSERT INTO caldav_items(href,calendar,uid,etag,raw,problem) VALUES(?,?,'',?,'',?)
		ON CONFLICT(href) DO UPDATE SET etag=excluded.etag,synced=NULL,
		problem=CASE WHEN excluded.problem IS NULL AND caldav_items.uid!='' THEN 'no longer a usable VTODO' ELSE excluded.problem END`,
		href, calendar, etag, problem)
	return err
}
