package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// Migrate upgrades an existing Lists store, taking an R92 backup before changing its contents.
func Migrate(ctx context.Context, db *sql.DB, root *os.Root, now time.Time) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	// Take the writer lock before reading the old schema and copying the registers.
	if _, err := tx.ExecContext(ctx, `UPDATE meta SET value=value WHERE 0`); err != nil {
		return err
	}
	var raw, derived string
	var written bool
	if err := tx.QueryRowContext(ctx, `SELECT coalesce((SELECT value FROM meta WHERE key='schema_version'),'1'),
		coalesce((SELECT value FROM meta WHERE key='derived_version'),''), EXISTS (SELECT 1 FROM fields)`).Scan(&raw, &derived, &written); err != nil {
		return err
	}
	version, err := strconv.ParseUint(raw, 10, 32)
	if err != nil {
		version = 1
	}
	if version > 2 {
		return nil
	}
	if version < 2 && written {
		var keep int
		if err := tx.QueryRowContext(ctx, `SELECT coalesce((SELECT CASE value WHEN '10' THEN 10 WHEN '20' THEN 20 WHEN '30' THEN 30 ELSE 5 END FROM meta WHERE key='backup_keep'),5)`).Scan(&keep); err != nil {
			return err
		}
		if err := writeMigrationBackup(ctx, root, now, keep); err != nil {
			return fmt.Errorf("backup before migration: %w", err)
		}
	}
	if _, err := tx.ExecContext(ctx, baseSchema); err != nil {
		return err
	}
	for _, column := range [][2]string{{"caldav_items", "synced"}, {"caldav_items", "problem"}, {"caldav_calendars", "tag"}, {"caldav_calendars", "token"}, {"caldav_calendars", "kept"}} {
		var present bool
		if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM pragma_table_info(?) WHERE name=?)`, column[0], column[1]).Scan(&present); err != nil {
			return err
		}
		if !present {
			if _, err := tx.ExecContext(ctx, "ALTER TABLE "+column[0]+" ADD COLUMN "+column[1]+" TEXT"); err != nil {
				return err
			}
		}
	}
	if derived != "5" {
		if _, err := tx.ExecContext(ctx, `DROP TABLE IF EXISTS lists; DROP TABLE IF EXISTS tasks; DROP TABLE IF EXISTS task_tags;
			DROP TABLE IF EXISTS attachments; DROP TABLE IF EXISTS filters;`); err != nil {
			return err
		}
	}
	if _, err := tx.ExecContext(ctx, derivedSchema); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `INSERT OR IGNORE INTO lists(id) VALUES ('inbox')`); err != nil {
		return err
	}
	if derived != "5" {
		if err := rebuildMigrationProjections(ctx, tx); err != nil {
			return err
		}
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO meta(key,value) VALUES ('schema_version','2'),('derived_version','5')
		ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE value!=excluded.value`); err != nil {
		return err
	}
	id := newTaskID(now)
	if _, err := tx.ExecContext(ctx, `INSERT OR IGNORE INTO meta(key,value) VALUES ('device',?)`, id[len(id)-12:]); err != nil {
		return err
	}
	var held bool
	if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM meta WHERE key='tidy_hold')`).Scan(&held); err != nil {
		return err
	}
	if !held {
		clock, err := loadWriteClock(ctx, tx)
		if err != nil {
			return err
		}
		if err := tidySubtasks(ctx, tx, clock, now); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func rebuildMigrationProjections(ctx context.Context, tx *sql.Tx) error {
	rows, err := tx.QueryContext(ctx, `SELECT DISTINCT kind,id FROM fields ORDER BY kind,id`)
	if err != nil {
		return err
	}
	defer rows.Close()
	var entities [][2]string
	for rows.Next() {
		var e [2]string
		if err := rows.Scan(&e[0], &e[1]); err != nil {
			return err
		}
		entities = append(entities, e)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	for _, e := range entities {
		if err := materializeEntity(ctx, tx, e[0], e[1]); err != nil {
			return err
		}
	}
	return rebuildTree(ctx, tx)
}

func writeMigrationBackup(ctx context.Context, root *os.Root, now time.Time, keep int) error {
	if err := root.MkdirAll("backups", 0700); err != nil {
		return err
	}
	if info, err := root.Lstat("backups"); err != nil {
		return err
	} else if !info.IsDir() || info.Mode().Perm()&0077 != 0 {
		return errors.New("backup directory must be private")
	}
	name := fmt.Sprintf("Lists_(%s)_%s.listsbackup", now.Format("2006-01-02-15_04_05"), newTaskID(now))
	if err := WriteBackup(ctx, root, filepath.Join(root.Name(), "backups", name), now); err != nil {
		return err
	}
	backups, err := root.OpenRoot("backups")
	if err != nil {
		return err
	}
	defer backups.Close()
	entries, err := fs.ReadDir(backups.FS(), ".")
	if err != nil {
		return err
	}
	// Always keep the new safety archive, even if the local clock moved backward.
	remaining := keep - 1
	for i := len(entries) - 1; i >= 0; i-- {
		entry := entries[i]
		old := entry.Name()
		if old == name || !entry.Type().IsRegular() || !strings.HasSuffix(old, ".listsbackup") {
			continue
		}
		stamp, ok := strings.CutPrefix(old, "Lists_(")
		if !ok {
			continue
		}
		stamp, _, ok = strings.Cut(stamp, ")")
		if _, err := time.Parse("2006-01-02-15_04_05", stamp); !ok || err != nil {
			continue
		}
		if remaining > 0 {
			remaining--
		} else if err := backups.Remove(old); err != nil {
			return err
		}
	}
	return nil
}
