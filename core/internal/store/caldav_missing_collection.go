package store

import (
	"context"
	"database/sql"
	"errors"
	"maps"
	"slices"
	"time"
)

func reconcileCalDAVMissingCollections(ctx context.Context, db *sql.DB, current map[string]string, gone map[string]bool, now time.Time) error {
	if len(gone) == 0 {
		return nil
	}
	return writeTransaction(ctx, db, func(tx *sql.Tx) error {
		for _, href := range slices.Sorted(maps.Keys(gone)) {
			if !gone[href] {
				continue
			}
			var id string
			err := tx.QueryRowContext(ctx, `DELETE FROM caldav_calendars WHERE href=? RETURNING list_id`, href).Scan(&id)
			if errors.Is(err, sql.ErrNoRows) {
				continue
			}
			if err != nil {
				return err
			}
			if id == "inbox" || current[id] != "" {
				continue
			}
			clock, err := loadWriteClock(ctx, tx)
			if err != nil {
				return err
			}
			if err := writeFields(ctx, tx, clock, now, "list", id, []taskField{{"deleted", true}}); err != nil {
				return err
			}
			if err := materializeEntity(ctx, tx, "list", id); err != nil {
				return err
			}
		}
		return rebuildTree(ctx, tx)
	})
}
