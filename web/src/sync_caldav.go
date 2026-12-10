package main

import (
	"context"
	"crypto/sha1"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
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
	nudges                  *syncNudges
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
	if s.nudges != nil {
		inbox := calendars["inbox"]
		defer func() {
			s.enqueueCalDAVNudges(inbox, found, report.Pushed > 0)
		}()
	}
	targets, err := s.tasks()
	if err != nil {
		return report, err
	}
	var moveProblems []string
	for _, task := range targets {
		calendar := calendars[task.list]
		if calendar == "" {
			continue
		}
		wrote, err := s.pushTask(task, calendar)
		if wrote {
			report.Pushed++
		}
		if errors.Is(err, errCalDAVRetargetConflict) {
			moveProblems = append(moveProblems, fmt.Sprintf("task %q: %v", task.id, err))
			continue
		}
		if err != nil {
			return report, err
		}
	}
	removed, err := s.retireCalendars(calendars)
	report.Pushed += removed
	if err == nil && len(moveProblems) != 0 {
		err = calDAVMoveProblems(strings.Join(moveProblems, "; "))
	}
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
	if home != "" {
		calendars, found, err := caldav.CalendarsAt(s.ctx, s.address, s.user, s.password, home)
		if err != nil {
			return "", nil, err
		}
		if found {
			return home, calendars, nil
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
	return caldav.Discover(s.ctx, s.address, s.user, s.password)
}

func normalizeCalDAVAddress(address string) string {
	return strings.TrimRight(strings.TrimSpace(address), "/")
}

func (s calDAVExchange) invalidateCalendarRead(href string) error {
	// Our cache may include a write that the old token never saw. Even a tag
	// that returns to the old value cannot describe that cache.
	_, err := s.db.ExecContext(s.ctx, `UPDATE caldav_calendars SET tag=NULL,token=NULL,kept=NULL
		WHERE href=? AND (tag IS NOT NULL OR token IS NOT NULL OR kept IS NOT NULL)`, href)
	return err
}

func (s calDAVExchange) reconcileCalendarReads(reads map[string]calDAVRead, gone map[string]string, current map[string]caldav.Calendar) (int, error) {
	tx, err := s.db.BeginTx(s.ctx, nil)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()
	rows, err := tx.QueryContext(s.ctx, `SELECT calendar,href,uid FROM caldav_items
		WHERE calendar IN (SELECT href FROM caldav_calendars) ORDER BY href`)
	if err != nil {
		return 0, err
	}
	missing := map[string]string{}
	for rows.Next() {
		var calendar, href, uid string
		if err := rows.Scan(&calendar, &href, &uid); err != nil {
			rows.Close()
			return 0, err
		}
		read := reads[calendar]
		if gone[calendar] != "" || read.removed[href] || read.listed != nil && !read.listed[href] {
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
	for href, read := range reads {
		// Commit checkpoints with removals; neither may get ahead of the other.
		if _, err := tx.ExecContext(s.ctx, `UPDATE caldav_calendars SET tag=nullif(?,''),token=nullif(?,'') WHERE href=?`,
			read.tag, read.token, href); err != nil {
			return count, err
		}
		if read.tag == "" && read.token == "" {
			continue
		}
		_, digest, _, err := s.calendarObjectVersions(tx, href)
		if err != nil {
			return count, err
		}
		if _, err := tx.ExecContext(s.ctx, `INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
			calDAVReadKeyPrefix+href, s.calendarCheckpoint(read.tag, read.token, digest)); err != nil {
			return count, err
		}
	}
	if _, err := tx.ExecContext(s.ctx, `DELETE FROM meta WHERE key GLOB ? AND NOT EXISTS
		(SELECT 1 FROM caldav_calendars WHERE href=substr(meta.key,length(?)+1))`, calDAVReadKeyPrefix+"*", calDAVReadKeyPrefix); err != nil {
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
