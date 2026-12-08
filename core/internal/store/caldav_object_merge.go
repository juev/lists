package store

import (
	"context"
	"database/sql"
	"time"

	"github.com/juev/lists/core/internal/caldav"
)

func mergeCalDAVObject(ctx context.Context, db *sql.DB, list, calendar, href, etag, body string, now time.Time) (bool, error) {
	parsed, err := caldav.ParseCalendar(body)
	if err != nil {
		return false, err
	}
	remote := caldav.ReadTask(parsed, now.Location())
	if remote == nil || !validCalDAVUID(remote.UID) {
		return false, nil
	}
	applied := false
	err = writeTransaction(ctx, db, func(tx *sql.Tx) error {
		var previousETag string
		err := tx.QueryRowContext(ctx, `SELECT etag FROM caldav_items WHERE href=? AND calendar=? AND uid=? AND raw=? AND problem IS NULL`,
			href, calendar, remote.UID, body).Scan(&previousETag)
		switch err {
		case nil:
			if previousETag == etag {
				return nil
			}
			// Revalidating unchanged content is not a second completion, even without ETags.
			_, err := tx.ExecContext(ctx, `UPDATE caldav_items SET etag=? WHERE href=?`, etag, href)
			return err
		case sql.ErrNoRows:
		default:
			return err
		}
		if err := mergeCalDAVTaskFields(ctx, tx, list, remote, now); err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx, `INSERT INTO caldav_items(href,calendar,uid,etag,raw) VALUES(?,?,?,?,?)
			ON CONFLICT(href) DO UPDATE SET calendar=excluded.calendar,uid=excluded.uid,etag=excluded.etag,
			raw=excluded.raw,synced=NULL,problem=NULL`, href, calendar, remote.UID, etag, body)
		applied = err == nil
		return err
	})
	return applied && err == nil, err
}
