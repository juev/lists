package store

import (
	"context"
	"database/sql"
	"errors"
	"time"

	"github.com/juev/lists/core/internal/caldav"
)

func reconcileCalDAVMissingObjects(ctx context.Context, db *sql.DB, checked map[string][]caldav.ObjectRef, now time.Time) error {
	if len(checked) == 0 {
		return nil
	}
	listed := map[string]bool{}
	for _, items := range checked {
		for _, item := range items {
			listed[item.Href] = true
		}
	}
	return writeTransaction(ctx, db, func(tx *sql.Tx) error {
		rows, err := tx.QueryContext(ctx, `SELECT i.href,i.calendar,i.uid,coalesce(t.deleted=0 AND t.purged=0,0)
			FROM caldav_items i LEFT JOIN tasks t ON t.id=i.uid ORDER BY i.href`)
		if err != nil {
			return err
		}
		defer rows.Close()
		type missingObject struct {
			href, uid string
			live      bool
		}
		var missing []missingObject
		keep := map[string]bool{}
		for rows.Next() {
			var item missingObject
			var calendar string
			if err := rows.Scan(&item.href, &calendar, &item.uid, &item.live); err != nil {
				return err
			}
			if _, complete := checked[calendar]; complete && !listed[item.href] {
				missing = append(missing, item)
			} else {
				keep[item.uid] = true
			}
		}
		if err := errors.Join(rows.Err(), rows.Close()); err != nil {
			return err
		}
		var edits []taskWrite
		for _, item := range missing {
			if item.live && !keep[item.uid] {
				edits = append(edits, taskWrite{item.uid, []taskField{{"deleted", true}}})
				keep[item.uid] = true
			}
		}
		if err := applyTaskWrites(ctx, tx, nil, now, func(*sql.Tx) ([]taskWrite, error) { return edits, nil }); err != nil {
			return err
		}
		for _, item := range missing {
			if _, err := tx.ExecContext(ctx, `DELETE FROM caldav_items WHERE href=?`, item.href); err != nil {
				return err
			}
		}
		return nil
	})
}
