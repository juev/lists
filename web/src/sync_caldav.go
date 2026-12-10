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
	s.moveScope = fmt.Sprintf("%s%x:", calDAVMovePrefix, sha256.Sum256([]byte(normalizeCalDAVAddress(s.address)+"\x00"+s.user+"\x00"+home)))
	calendars, report, err := s.syncCalendars(home, found)
	if err != nil {
		return report, err
	}
	seen := map[string]bool{}
	for _, list := range slices.Sorted(maps.Keys(calendars)) {
		pulled, err := s.pullCalendar(list, calendars[list], seen)
		report.Pulled += pulled
		if err != nil {
			return report, err
		}
	}
	pulled, err := s.markMissing(seen)
	report.Pulled += pulled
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
	return report, nil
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
		return "", nil, errors.New("configured CalDAV calendar home changed")
	}
	if home == "" {
		if _, err := s.db.ExecContext(s.ctx, `INSERT INTO meta(key,value) VALUES ('caldav_home',?)
			ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE value=''`, foundHome); err != nil {
			return "", nil, err
		}
	}
	return foundHome, found, nil
}

func normalizeCalDAVAddress(address string) string {
	return strings.TrimRight(strings.TrimSpace(address), "/")
}

func (s calDAVExchange) pullCalendar(list, calendar string, seen map[string]bool) (int, error) {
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

func (s calDAVExchange) markMissing(seen map[string]bool) (int, error) {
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
	return count, tx.Commit()
}

type calDAVTask struct {
	id, list string
	gone     bool
}

func (s calDAVExchange) tasks() ([]calDAVTask, error) {
	rows, err := s.db.QueryContext(s.ctx, `SELECT id,eff_list,eff_deleted OR purged FROM tasks ORDER BY id`)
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
