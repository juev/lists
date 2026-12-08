package store

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/juev/lists/core/internal/caldav"
)

// ExchangeCalDAV runs an explicit pass against a previously unused or already bound store.
func ExchangeCalDAV(ctx context.Context, db *sql.DB, root *os.Root, address, user, password string, now time.Time) (ExchangeReport, error) {
	var report ExchangeReport
	home, calendars, err := caldav.Discover(ctx, address, user, password)
	if err != nil {
		return report, err
	}
	binding := fmt.Sprintf("caldav:%x", sha256.Sum256([]byte(address+"\x00"+user+"\x00"+home)))
	if err := bindCalDAV(ctx, db, binding); err != nil {
		return report, err
	}
	byList := map[string]string{}
	present := map[string]bool{}
	checked := map[string][]caldav.ObjectRef{}
	for _, calendar := range calendars {
		present[calendar.Href] = true
		id := calDAVListID(calendar.Href)
		if byList[id] != "" {
			continue
		}
		if _, err := mergeCalDAVCalendar(ctx, db, calendar, now); err != nil {
			return report, err
		}
		byList[id] = calendar.Href
		count, items, err := pullCalDAVCalendar(ctx, db, root, address, user, password, calendar.Href, id, now)
		report.Pulled += count
		if err != nil {
			return report, err
		}
		checked[calendar.Href] = items
	}
	known, err := scanIDs(ctx, db, `SELECT href FROM caldav_calendars ORDER BY href`)
	if err != nil {
		return report, err
	}
	gone := map[string]bool{}
	for _, href := range known {
		if present[href] {
			continue
		}
		missing, err := caldav.CollectionMissing(ctx, address, user, password, href)
		if err != nil {
			return report, err
		}
		if missing {
			gone[href], checked[href] = true, nil
		}
	}
	if err := reconcileCalDAVMissingObjects(ctx, db, checked, now); err != nil {
		return report, err
	}
	if err := reconcileCalDAVMissingCollections(ctx, db, byList, gone, now); err != nil {
		return report, err
	}
	for _, calendar := range calendars {
		id := calDAVListID(calendar.Href)
		if byList[id] != calendar.Href {
			continue
		}
		wrote, err := updateCalDAVCalendar(ctx, db, address, user, password, id, calendar)
		if err != nil {
			return report, err
		}
		if wrote {
			report.Pushed++
		}
	}
	pending, err := scanIDs(ctx, db, `SELECT id FROM lists WHERE deleted=0 AND id NOT IN (SELECT list_id FROM caldav_calendars) ORDER BY id`)
	if err != nil {
		return report, err
	}
	for _, id := range pending {
		href, err := createCalDAVCalendar(ctx, db, address, user, password, home, id)
		if err != nil {
			return report, err
		}
		byList[id] = href
		report.Pushed++
	}
	ids, err := scanIDs(ctx, db, `SELECT id FROM tasks ORDER BY id`)
	if err != nil {
		return report, err
	}
	for _, id := range ids {
		var list string
		var deleted bool
		if err := db.QueryRowContext(ctx, `SELECT eff_list,eff_deleted OR purged FROM tasks WHERE id=?`, id).Scan(&list, &deleted); err != nil {
			return report, err
		}
		calendar := byList[list]
		if calendar == "" && !deleted {
			continue
		}
		var href, oldCalendar, etag, raw string
		var problem bool
		err := db.QueryRowContext(ctx, `SELECT href,calendar,etag,raw,problem IS NOT NULL FROM caldav_items WHERE uid=?
			ORDER BY calendar=? DESC,href LIMIT 1`, id, calendar).Scan(&href, &oldCalendar, &etag, &raw, &problem)
		if errors.Is(err, sql.ErrNoRows) {
			if deleted {
				continue
			}
			href = calendar + calDAVObjectName(id)
		} else if err != nil {
			return report, err
		} else if !deleted && oldCalendar != calendar || problem || etag == "" || raw == "" {
			// shortcut: keep tasks at their old href until the move path can preserve the remote object.
			continue
		}
		var changed bool
		if deleted {
			if _, fullyRead := checked[oldCalendar]; !fullyRead {
				continue
			}
			changed, err = caldav.DeleteObject(ctx, address, user, password, href, etag)
			if err == nil {
				_, err = db.ExecContext(ctx, `DELETE FROM caldav_items WHERE href=? AND etag=?`, href, etag)
			}
		} else {
			changed, err = pushCalDAVTask(ctx, db, root, address, user, password, list, calendar, href, id, etag, raw, now)
		}
		if err != nil {
			return report, err
		}
		if changed {
			report.Pushed++
		}
	}
	for _, calendar := range calendars {
		id := calDAVListID(calendar.Href)
		if id == "inbox" || byList[id] != calendar.Href {
			continue
		}
		var deleted bool
		if err := db.QueryRowContext(ctx, `SELECT deleted FROM lists WHERE id=?`, id).Scan(&deleted); err != nil {
			return report, err
		}
		if !deleted {
			continue
		}
		removed, err := caldav.DeleteEmptyCalendar(ctx, address, user, password, calendar.Href)
		if err != nil {
			return report, err
		}
		if removed {
			if _, err := db.ExecContext(ctx, `DELETE FROM caldav_calendars WHERE href=? AND list_id=?`, calendar.Href, id); err != nil {
				return report, err
			}
			report.Pushed++
		}
	}
	return report, nil
}

func bindCalDAV(ctx context.Context, db *sql.DB, binding string) error {
	return writeTransaction(ctx, db, func(tx *sql.Tx) error {
		var bound string
		var existing bool
		if err := tx.QueryRowContext(ctx, `SELECT coalesce((SELECT value FROM meta WHERE key='go_folder_vault'),''),
			EXISTS(SELECT 1 FROM meta WHERE key IN ('sync','sealed_vault')) OR EXISTS(SELECT 1 FROM caldav_calendars)
			OR EXISTS(SELECT 1 FROM peers) OR EXISTS(SELECT 1 FROM outbox)`).Scan(&bound, &existing); err != nil {
			return err
		}
		if bound != "" && bound != binding || bound == "" && existing {
			return errors.New("Go CalDAV exchange requires a fresh sync state or its existing binding")
		}
		_, err := tx.ExecContext(ctx, `INSERT OR IGNORE INTO meta(key,value) VALUES('go_folder_vault',?)`, binding)
		return err
	})
}

func calDAVObjectName(uid string) string {
	if len(uid) <= 100 && !strings.ContainsFunc(uid, func(r rune) bool {
		return !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-' || r == '_' || r == '.')
	}) {
		return uid + ".ics"
	}
	return calDAVNameUUID("\x6b\xa7\xb8\x12\x9d\xad\x11\xd1\x80\xb4\x00\xc0\x4f\xd4\x30\xc8", uid) + ".ics"
}
