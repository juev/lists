package store

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"time"

	"github.com/juev/lists/core/internal/caldav"
)

func pushCalDAVTask(ctx context.Context, db *sql.DB, root *os.Root, address, user, password, list, calendar, href, uid, etag, base string, now time.Time) error {
	if (etag == "") != (base == "") {
		return errors.New("CalDAV write needs both the existing body and ETag")
	}
	for attempt := range 2 {
		body, err := renderCalDAVTask(ctx, db, root, uid, base, now)
		if err != nil {
			return err
		}
		if base != "" {
			previous, err := caldav.ParseCalendar(base)
			if err != nil {
				return err
			}
			next, err := caldav.ParseCalendar(body)
			if err != nil {
				return err
			}
			if caldav.Fingerprint(previous) == caldav.Fingerprint(next) {
				return nil
			}
		}
		version, err := caldav.PutObject(ctx, address, user, password, href, etag, body)
		if err == nil {
			return writeTransaction(ctx, db, func(tx *sql.Tx) error {
				return saveCalDAVItem(ctx, tx, calendar, href, uid, version, body)
			})
		}
		if !errors.Is(err, caldav.ErrConflict) || attempt == 1 {
			return err
		}
		base, etag, err = caldav.GetObject(ctx, address, user, password, href)
		if err != nil {
			return err
		}
		parsed, err := caldav.ParseCalendar(base)
		if err != nil {
			return err
		}
		if remote := caldav.ReadTask(parsed, now.Location()); remote == nil || remote.UID != uid || etag == "" {
			return caldav.ErrConflict
		}
		if _, err := mergeCalDAVObject(ctx, db, root, list, calendar, href, etag, base, now); err != nil {
			return err
		}
	}
	return caldav.ErrConflict
}
