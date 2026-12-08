package store

import (
	"bytes"
	"context"
	"crypto/rand"
	"database/sql"
	"errors"
	"os"
	"time"

	"github.com/juev/lists/core/internal/caldav"
)

func mergeCalDAVObject(ctx context.Context, db *sql.DB, root *os.Root, list, calendar, href, etag, body string, now time.Time) (bool, error) {
	parsed, err := caldav.ParseCalendar(body)
	if err != nil {
		return false, err
	}
	remote := caldav.ReadTask(parsed, now.Location())
	if remote == nil || !validCalDAVUID(remote.UID) {
		return false, nil
	}
	return mergeCalDAVTaskObject(ctx, db, root, list, calendar, href, etag, body, now, parsed, remote)
}

func mergeCalDAVTaskObject(ctx context.Context, db *sql.DB, root *os.Root, list, calendar, href, etag, body string, now time.Time, parsed *caldav.Component, remote *caldav.RemoteTask) (bool, error) {
	applied := false
	err := writeTransaction(ctx, db, func(tx *sql.Tx) error {
		var previousETag, previousBody string
		err := tx.QueryRowContext(ctx, `SELECT etag,raw FROM caldav_items WHERE href=? AND calendar=? AND uid=? AND problem IS NULL`,
			href, calendar, remote.UID).Scan(&previousETag, &previousBody)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		same := previousBody == body
		if !same && previousBody != "" {
			previous, err := caldav.ParseCalendar(previousBody)
			same = err == nil && caldav.Fingerprint(previous) == caldav.Fingerprint(parsed)
		}
		if same {
			if previousETag == etag && previousBody == body {
				return nil
			}
			// A reformatted copy is not a second occurrence, even without ETags.
			_, err := tx.ExecContext(ctx, `UPDATE caldav_items SET etag=?,raw=? WHERE href=?`, etag, body, href)
			return err
		}
		if err := saveCalDAVBlobs(root, caldav.AttachmentBlobs(parsed)); err != nil {
			return err
		}
		if err := mergeCalDAVTaskFields(ctx, tx, list, remote, now); err != nil {
			return err
		}
		err = saveCalDAVItem(ctx, tx, calendar, href, remote.UID, etag, body)
		applied = err == nil
		return err
	})
	return applied && err == nil, err
}

func saveCalDAVItem(ctx context.Context, tx *sql.Tx, calendar, href, uid, etag, body string) error {
	_, err := tx.ExecContext(ctx, `INSERT INTO caldav_items(href,calendar,uid,etag,raw) VALUES(?,?,?,?,?)
		ON CONFLICT(href) DO UPDATE SET calendar=excluded.calendar,uid=excluded.uid,etag=excluded.etag,
		raw=excluded.raw,synced=NULL,problem=NULL`, href, calendar, uid, etag, body)
	return err
}

func saveCalDAVBlobs(root *os.Root, data map[string][]byte) error {
	if len(data) == 0 {
		return nil
	}
	if root == nil {
		return errors.New("missing local blob store for CalDAV attachment")
	}
	blobs, err := root.OpenRoot("blobs")
	if err != nil {
		return err
	}
	defer blobs.Close()
	for digest, body := range data {
		part := ".caldav-" + rand.Text() + ".part"
		size, actual, err := stageAttachmentBlob(blobs, part, bytes.NewReader(body), uint64(len(body)))
		if err != nil {
			return err
		}
		if actual == digest {
			err = publishAttachmentBlob(blobs, part, digest, size)
		} else {
			err = errors.New("CalDAV attachment does not match its digest")
		}
		if err := errors.Join(err, blobs.Remove(part)); err != nil {
			return err
		}
	}
	return nil
}
