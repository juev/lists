package store

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"time"

	"github.com/juev/lists/core/internal/caldav"
)

func pushCalDAVTask(ctx context.Context, db *sql.DB, root *os.Root, address, user, password, list, calendar, href, uid, etag, base string, now time.Time) (bool, error) {
	if (etag == "") != (base == "") {
		return false, errors.New("CalDAV write needs both the existing body and ETag")
	}
	for attempt := range 2 {
		body, err := renderCalDAVTask(ctx, db, root, uid, base, now)
		if err != nil {
			return false, err
		}
		if base != "" {
			previous, err := caldav.ParseCalendar(base)
			if err != nil {
				return false, err
			}
			next, err := caldav.ParseCalendar(body)
			if err != nil {
				return false, err
			}
			if caldav.Fingerprint(previous) == caldav.Fingerprint(next) {
				return false, nil
			}
		}
		version, err := caldav.PutObject(ctx, address, user, password, href, etag, body)
		if err == nil {
			return true, writeTransaction(ctx, db, func(tx *sql.Tx) error {
				return saveCalDAVItem(ctx, tx, calendar, href, uid, version, body)
			})
		}
		if !errors.Is(err, caldav.ErrConflict) || attempt == 1 {
			return false, err
		}
		base, etag, err = caldav.GetObject(ctx, address, user, password, href)
		if err != nil {
			return false, err
		}
		parsed, err := caldav.ParseCalendar(base)
		if err != nil {
			return false, err
		}
		remote := caldav.ReadTask(parsed, now.Location())
		if remote == nil || remote.UID != uid || etag == "" {
			return false, caldav.ErrConflict
		}
		if _, err := mergeCalDAVTaskObject(ctx, db, root, list, calendar, href, etag, base, now, parsed, remote); err != nil {
			return false, err
		}
	}
	return false, caldav.ErrConflict
}
