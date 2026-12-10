package main

import (
	"context"
	"crypto/sha1"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"slices"
	"strings"
	"time"
	"unicode"

	"github.com/juev/lists/web/internal/caldav"
)

type calDAVExchange struct {
	ctx                     context.Context
	db                      *sql.DB
	root                    *os.Root
	address, user, password string
	now                     time.Time
	moveScope               string
}

// The caller serializes CalDAV runs for the same database.
func (s calDAVExchange) run() (registerSyncReport, error) {
	home, found, err := s.discoverCalendars()
	if err != nil {
		return registerSyncReport{}, err
	}
	s.moveScope = s.moveScopeAt(home)
	calendars, report, err := s.syncCalendars(home, found)
	if err != nil {
		return report, err
	}
	targets, err := s.tasks()
	if err != nil {
		return report, err
	}
	for _, task := range targets {
		calendar := calendars[task.list]
		if calendar == "" {
			continue
		}
		wrote, err := s.pushTask(task, calendar)
		if err != nil {
			return report, err
		}
		if wrote {
			report.Pushed++
		}
	}
	removed, err := s.retireCalendars(calendars)
	report.Pushed += removed
	return report, err
}

func (s calDAVExchange) moveScopeAt(home string) string {
	scope := normalizeCalDAVAddress(s.address) + "\x00" + s.user + "\x00" + home
	return fmt.Sprintf("%s%x:", calDAVMovePrefix, sha256.Sum256([]byte(scope)))
}

func (s calDAVExchange) discoverCalendars() (string, []caldav.Calendar, error) {
	var config, home string
	if err := s.db.QueryRowContext(s.ctx, `SELECT
		coalesce((SELECT value FROM meta WHERE key='sync'),''),
		coalesce((SELECT value FROM meta WHERE key='caldav_home'),'')`).Scan(&config, &home); err != nil {
		return "", nil, err
	}
	var settings storedSyncConfig
	if json.Unmarshal([]byte(config), &settings) != nil || settings.Kind != "caldav" ||
		normalizeCalDAVAddress(settings.URL) != normalizeCalDAVAddress(s.address) || settings.User != s.user {
		return "", nil, errors.New("CalDAV exchange requires the configured address and user")
	}
	foundHome, found, err := caldav.Discover(s.ctx, s.address, s.user, s.password)
	if err != nil {
		return "", nil, err
	}
	if home != "" && foundHome != home {
		gone, err := caldav.CollectionMissing(s.ctx, s.address, s.user, s.password, home)
		if err != nil {
			return "", nil, err
		}
		if !gone {
			return "", nil, errors.New("the previous CalDAV calendar home still exists")
		}
		var pending bool
		if err := s.db.QueryRowContext(s.ctx, `SELECT EXISTS(SELECT 1 FROM meta WHERE key GLOB ?)`,
			s.moveScopeAt(home)+"*").Scan(&pending); err != nil {
			return "", nil, err
		}
		if pending {
			return "", nil, errors.New("CalDAV calendar home moved while a task move was pending")
		}
	}
	return foundHome, found, nil
}

func normalizeCalDAVAddress(address string) string {
	return strings.TrimRight(strings.TrimSpace(address), "/")
}

func (s calDAVExchange) pullCalendar(list, calendar string, retired bool, seen map[string]bool) (int, error) {
	objects, err := caldav.ListObjects(s.ctx, s.address, s.user, s.password, calendar)
	if err != nil {
		return 0, err
	}
	var pulled int
	for _, object := range objects {
		var known string
		err := s.db.QueryRowContext(s.ctx, `SELECT etag FROM caldav_items WHERE href=? AND calendar=?`, object.Href, calendar).Scan(&known)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return pulled, err
		}
		if object.ETag != "" && object.ETag == known {
			seen[object.Href] = true
			continue
		}
		body, etag, err := caldav.GetObject(s.ctx, s.address, s.user, s.password, object.Href)
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		seen[object.Href] = true
		if etag == "" {
			etag = object.ETag
		}
		parsed, parseErr := caldav.ParseCalendar(body)
		if errors.Is(err, caldav.ErrUnreadableObject) {
			parseErr = err
		} else if err != nil {
			return pulled, err
		}
		var task *caldav.RemoteTask
		if parseErr == nil {
			task = caldav.ReadTask(parsed, s.now.Location())
		}
		if task == nil || !validCalDAVUID(task.UID) {
			if err := s.rememberUnreadable(calendar, object.Href, etag, parseErr != nil); err != nil {
				return pulled, err
			}
			continue
		}
		if retired {
			var known bool
			if err := s.db.QueryRowContext(s.ctx, `SELECT EXISTS(SELECT 1 FROM tasks WHERE id=? AND list_id=?)
				OR EXISTS(SELECT 1 FROM caldav_items WHERE href=? AND uid=?)`,
				task.UID, list, object.Href, task.UID).Scan(&known); err != nil {
				return pulled, err
			}
			if !known {
				// A foreign task added to a retired calendar stays on the server.
				// If it reused an href, discard the previous task's delete precondition.
				if _, err := s.db.ExecContext(s.ctx, `UPDATE caldav_items SET uid='',etag='',raw='',synced=NULL,problem=NULL
					WHERE href=? AND uid<>''`, object.Href); err != nil {
					return pulled, err
				}
				continue
			}
		}
		count, err := s.mergeObject(list, calendar, object.Href, etag, body, parsed, task)
		pulled += count
		if err != nil {
			return pulled, err
		}
	}
	return pulled, nil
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

func (s calDAVExchange) markMissing(seen map[string]bool, gone map[string]string, current map[string]caldav.Calendar) (int, error) {
	tx, err := s.db.BeginTx(s.ctx, nil)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()
	rows, err := tx.QueryContext(s.ctx, `SELECT href,uid FROM caldav_items
		WHERE calendar IN (SELECT href FROM caldav_calendars) ORDER BY href`)
	if err != nil {
		return 0, err
	}
	missing := map[string]string{}
	for rows.Next() {
		var href, uid string
		if err := rows.Scan(&href, &uid); err != nil {
			rows.Close()
			return 0, err
		}
		if !seen[href] {
			missing[href] = uid
		}
	}
	if err := errors.Join(rows.Err(), rows.Close()); err != nil {
		return 0, err
	}
	var count int
	for _, href := range slices.Sorted(maps.Keys(missing)) {
		uid := missing[href]
		if _, err := tx.ExecContext(s.ctx, `DELETE FROM caldav_items WHERE href=?`, href); err != nil {
			return 0, err
		}
		var trash bool
		if err := tx.QueryRowContext(s.ctx, `SELECT EXISTS(SELECT 1 FROM tasks WHERE id=? AND deleted=0 AND purged=0)
			AND NOT EXISTS(SELECT 1 FROM caldav_items WHERE uid=?)
			AND NOT EXISTS(SELECT 1 FROM meta WHERE key=?)`, uid, uid, s.moveScope+uid).Scan(&trash); err != nil {
			return 0, err
		}
		if trash {
			if _, err := writeFieldTx(s.ctx, tx, "task", uid, "deleted", "true", "", s.now); err != nil {
				return 0, err
			}
			count++
		}
	}
	lists, err := s.forgetMissingCalendars(tx, gone, current)
	count += lists
	if err != nil {
		return count, err
	}
	return count, tx.Commit()
}

type calDAVTask struct {
	id, list string
	gone     bool
}

func (s calDAVExchange) tasks() ([]calDAVTask, error) {
	// A peer can see a list deletion before its tasks have been removed or
	// moved. Wait for those object changes instead of moving the tasks to Inbox
	// or stamping a deletion that could overwrite a later restore.
	rows, err := s.db.QueryContext(s.ctx, `WITH RECURSIVE held(id) AS (
		SELECT t.id FROM tasks t JOIN lists l ON l.id=t.list_id
		JOIN fields tombstone ON tombstone.kind='list' AND tombstone.id=l.id AND tombstone.field='deleted'
		LEFT JOIN fields status ON status.kind='task' AND status.id=t.id AND status.field='deleted'
		WHERE l.deleted=1 AND t.deleted=0 AND t.purged=0 AND t.eff_parent IS NULL
		AND tombstone.stamp>coalesce(status.stamp,'')
		AND EXISTS(SELECT 1 FROM caldav_items i JOIN caldav_calendars c ON c.href=i.calendar
			WHERE i.uid=t.id AND c.list_id=l.id)
		UNION
		SELECT t.id FROM tasks t JOIN held h ON t.eff_parent=h.id
	) SELECT id,eff_list,eff_deleted OR purged FROM tasks AS t
	WHERE eff_deleted OR purged OR NOT EXISTS(SELECT 1 FROM held WHERE held.id=t.id)
	ORDER BY id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var tasks []calDAVTask
	for rows.Next() {
		var task calDAVTask
		if err := rows.Scan(&task.id, &task.list, &task.gone); err != nil {
			return nil, err
		}
		tasks = append(tasks, task)
	}
	return tasks, rows.Err()
}

func validCalDAVUID(uid string) bool {
	return uid != "" && len(uid) <= maxRegisterKeyBytes && !strings.ContainsFunc(uid, unicode.IsControl)
}

func calDAVObjectName(uid string) string {
	if len(uid) <= 100 && !strings.ContainsFunc(uid, func(r rune) bool {
		return !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-' || r == '_' || r == '.')
	}) {
		return uid + ".ics"
	}
	const namespaceOID = "\x6b\xa7\xb8\x12\x9d\xad\x11\xd1\x80\xb4\x00\xc0\x4f\xd4\x30\xc8"
	return calDAVNameUUID(namespaceOID, uid) + ".ics"
}

func calDAVNameUUID(namespace, value string) string {
	id := sha1.Sum([]byte(namespace + value))
	id[6] = id[6]&0x0f | 0x50
	id[8] = id[8]&0x3f | 0x80
	return formatTaskID(id[:16])
}
