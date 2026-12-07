package store

import (
	"archive/zip"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/juev/lists/core/internal/registers"
)

var errBackupFormat = errors.New("not a Lists backup")

// RestoreBackup replaces an offline v2 store after making a safety archive.
func RestoreBackup(ctx context.Context, db *sql.DB, root *os.Root, source string, now time.Time) error {
	archive, err := zip.OpenReader(source)
	if err != nil {
		return errors.Join(errBackupFormat, err)
	}
	defer archive.Close()
	manifest, err := archive.Open("manifest.json")
	if err != nil {
		return errors.Join(errBackupFormat, err)
	}
	var header backupManifest
	data, err := io.ReadAll(io.LimitReader(manifest, 1<<20+1))
	if err := errors.Join(err, manifest.Close()); err != nil {
		return errors.Join(errBackupFormat, err)
	}
	if len(data) > 1<<20 || json.Unmarshal(data, &header) != nil {
		return errBackupFormat
	}
	if header.Format != 1 {
		return errors.New("unsupported Lists backup format")
	}
	work, err := os.MkdirTemp("", "lists-restore-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(work)
	file := filepath.Join(work, "lists.sqlite")
	if err := extractRegisterDB(&archive.Reader, file); err != nil {
		return errors.Join(errBackupFormat, err)
	}
	uri := url.URL{Scheme: "file", Path: file, RawQuery: "mode=ro&immutable=1&_pragma=trusted_schema(0)"}
	backup, err := sql.Open("sqlite3", uri.String())
	if err != nil {
		return err
	}
	defer backup.Close()
	var schema string
	if err := backup.QueryRowContext(ctx, `SELECT sql FROM sqlite_schema WHERE type='table' AND name='fields'`).Scan(&schema); err != nil || !strings.HasPrefix(strings.ToUpper(schema), "CREATE TABLE ") {
		return errors.Join(errBackupFormat, err)
	}
	rows, err := backup.QueryContext(ctx, `SELECT kind,id,field,value,stamp FROM fields`)
	if err != nil {
		return errors.Join(errBackupFormat, err)
	}
	defer rows.Close()

	return writeTransaction(ctx, db, func(tx *sql.Tx) error {
		// Take the writer lock before backing up the destination so no intervening edit can be lost.
		if _, err := tx.ExecContext(ctx, `UPDATE meta SET value=value WHERE key='schema_version'`); err != nil {
			return err
		}
		var synced, hasFields bool
		if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM meta WHERE key IN ('sync','go_folder_vault')), EXISTS(SELECT 1 FROM fields)`).Scan(&synced, &hasFields); err != nil {
			return err
		}
		// shortcut: offline restore only, until Go can coordinate a restore with running sync.
		if synced {
			return errors.New("Go backup restore requires sync to be off")
		}
		if hasFields {
			if err := root.MkdirAll("backups", 0700); err != nil {
				return err
			}
			name := fmt.Sprintf("Lists_(%s)_%s.listsbackup", now.Format("2006-01-02-15_04_05"), newTaskID(now))
			if err := WriteBackup(ctx, root, filepath.Join(root.Name(), "backups", name), now); err != nil {
				return err
			}
		}
		if _, err := tx.ExecContext(ctx, `DELETE FROM fields; DELETE FROM kept; DELETE FROM tasks; DELETE FROM task_tags;
			DELETE FROM attachments; DELETE FROM filters; DELETE FROM lists; INSERT INTO lists(id) VALUES ('inbox');
			DELETE FROM peers; DELETE FROM outbox; DELETE FROM blobs_uploaded; DELETE FROM caldav_calendars; DELETE FROM caldav_items;
			DELETE FROM meta WHERE key IN ('sync_ok','sync_error','caldav_filters_sent','caldav_home','push_published','own_seq',
				'replace_remote','replace_kept_at','log_bytes','snap_bytes','blobs_whole','sealed_vault','force_snapshot');
			INSERT INTO meta(key,value) VALUES ('force_snapshot','1')`); err != nil {
			return err
		}
		device := newTaskID(now)
		if _, err := tx.ExecContext(ctx, `UPDATE meta SET value=? WHERE key='device'`, device[len(device)-12:]); err != nil {
			return err
		}
		type entity struct{ kind, id string }
		entities := make(map[entity]struct{})
		for rows.Next() {
			var c registers.Change
			var value string
			if err := rows.Scan(&c.Kind, &c.ID, &c.Field, &value, &c.Stamp); err != nil {
				return err
			}
			c.Value = json.RawMessage(value)
			changed, err := registers.Apply(ctx, tx, c, true)
			if err != nil {
				return err
			}
			if changed {
				entities[entity{c.Kind, c.ID}] = struct{}{}
			}
		}
		if err := rows.Err(); err != nil {
			return err
		}
		for e := range entities {
			if err := materializeEntity(ctx, tx, e.kind, e.id); err != nil {
				return err
			}
		}
		if err := rebuildTree(ctx, tx); err != nil {
			return err
		}
		clock, err := loadWriteClock(ctx, tx)
		if err != nil {
			return err
		}
		if err := tidySubtasks(ctx, tx, clock, now); err != nil {
			return err
		}
		return restoreBackupBlobs(root, archive.File, newTaskID(now))
	})
}

func extractRegisterDB(archive *zip.Reader, path string) error {
	in, err := archive.Open("lists.sqlite")
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	_, err = io.Copy(out, in)
	return errors.Join(err, out.Close())
}

func materializeEntity(ctx context.Context, tx *sql.Tx, kind, id string) error {
	if kind == "task" {
		if _, err := tx.ExecContext(ctx, `INSERT INTO tasks(id) VALUES (?) ON CONFLICT(id) DO NOTHING`, id); err != nil {
			return err
		}
		return materializeTask(ctx, tx, id)
	}
	if kind == "filter" {
		return materializeFilter(ctx, tx, id)
	}
	if kind == "blob" {
		_, err := tx.ExecContext(ctx, `DELETE FROM blobs_uploaded WHERE sha256=?`, id)
		return err
	}
	if kind != "list" && kind != "attachment" {
		return nil
	}
	f, err := loadFields(ctx, tx, kind, id)
	if err != nil {
		return err
	}
	switch kind {
	case "list":
		sort := f.text("sort")
		if sort == "" {
			sort = "manual"
		}
		_, err = tx.ExecContext(ctx, `INSERT OR REPLACE INTO lists (id,name,color,icon,sort,show_done,default_priority,default_due,pos,archived,deleted)
			VALUES (?,?,?,?,?,?,?,?,?,?,?)`, id, f.text("name"), f.text("color"), f.text("icon"), sort, f.flag("show_done"), f.integer("default_priority"),
			f.flag("default_due"), f.text("pos"), id != "inbox" && f.flag("archived"), id != "inbox" && f.flag("deleted"))
	case "attachment":
		digest := f.text("sha256")
		if _, err := blobPath(digest); err != nil {
			digest = ""
		}
		_, err = tx.ExecContext(ctx, `INSERT OR REPLACE INTO attachments(id,task_id,name,mime,size,sha256,deleted) VALUES (?,?,?,?,?,?,?)`,
			id, f.text("task"), f.text("name"), f.text("mime"), max(0, f.integer("size")), digest, f.flag("deleted"))
	}
	return err
}

func restoreBackupBlobs(root *os.Root, files []*zip.File, id string) error {
	blobs, err := root.OpenRoot("blobs")
	if err != nil {
		return err
	}
	defer blobs.Close()
	for _, entry := range files {
		hash, ok := strings.CutPrefix(entry.Name, "blobs/")
		if !ok || !entry.Mode().IsRegular() {
			continue
		}
		if _, err := blobPath(hash); err != nil {
			continue
		}
		if err := restoreBackupBlob(blobs, entry, hash, ".restore-"+id+".part"); err != nil {
			return err
		}
	}
	dir, err := blobs.Open(".")
	if err != nil {
		return err
	}
	return errors.Join(dir.Sync(), dir.Close())
}

func restoreBackupBlob(blobs *os.Root, entry *zip.File, hash, part string) error {
	info, err := blobs.Lstat(hash)
	if err == nil && info.Mode().IsRegular() {
		return nil // Rust keeps existing local content.
	}
	if err == nil || !errors.Is(err, fs.ErrNotExist) {
		return errors.Join(fs.ErrInvalid, err)
	}
	in, err := entry.Open()
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := blobs.OpenFile(part, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer blobs.Remove(part)
	digest := sha256.New()
	_, err = io.Copy(io.MultiWriter(out, digest), in)
	if err := errors.Join(err, out.Sync(), out.Close()); err != nil {
		return err
	}
	if fmt.Sprintf("%x", digest.Sum(nil)) != hash {
		return nil // Leave mismatched content missing, as the Rust restore does.
	}
	return blobs.Link(part, hash)
}
