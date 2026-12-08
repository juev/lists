package store

import (
	"context"
	"database/sql"
	"errors"
	"io/fs"
	"os"
	"time"

	"github.com/juev/lists/core/internal/caldav"
)

func pullCalDAVCalendar(ctx context.Context, db *sql.DB, root *os.Root, address, user, password, calendar, list string, now time.Time) (int, []caldav.ObjectRef, error) {
	items, err := caldav.ListObjects(ctx, address, user, password, calendar)
	if err != nil {
		return 0, nil, err
	}
	count := 0
	seen := items[:0]
	for _, item := range items {
		var known string
		if err := db.QueryRowContext(ctx, `SELECT etag FROM caldav_items WHERE href=? AND calendar=?`, item.Href, calendar).Scan(&known); err != nil && !errors.Is(err, sql.ErrNoRows) {
			return count, nil, err
		}
		if item.ETag != "" && item.ETag == known {
			seen = append(seen, item)
			continue
		}
		body, etag, err := caldav.GetObject(ctx, address, user, password, item.Href)
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if etag != "" {
			item.ETag = etag
		}
		seen = append(seen, item)
		var problem any
		if errors.Is(err, caldav.ErrUnreadableObject) {
			problem = "cannot read iCalendar body"
		} else if err != nil {
			return count, nil, err
		} else if parsed, err := caldav.ParseCalendar(body); err != nil {
			problem = "is not iCalendar"
		} else if remote := caldav.ReadTask(parsed, now.Location()); remote != nil && validCalDAVUID(remote.UID) {
			changed, err := mergeCalDAVTaskObject(ctx, db, root, list, calendar, item.Href, item.ETag, body, now, parsed, remote)
			if err != nil {
				return count, nil, err
			}
			if changed {
				count++
			}
			continue
		}
		if _, err := db.ExecContext(ctx, `INSERT INTO caldav_items(href,calendar,uid,etag,raw,problem) VALUES(?,?,'',?,'',?)
			ON CONFLICT(href) DO UPDATE SET etag=excluded.etag,problem=excluded.problem,synced=NULL,
			raw=CASE WHEN excluded.problem IS NULL THEN '' ELSE caldav_items.raw END`, item.Href, calendar, item.ETag, problem); err != nil {
			return count, nil, err
		}
	}
	return count, seen, nil
}
