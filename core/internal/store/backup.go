package store

import (
	"archive/zip"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"net/url"
	"os"
	"path/filepath"
	"time"
)

type backupManifest struct {
	Format  int    `json:"format"`
	Created string `json:"created"`
	Fields  int    `json:"fields"`
	Blobs   int    `json:"blobs"`
}

// WriteBackup publishes a Lists v1 archive without overwriting an existing file.
func WriteBackup(ctx context.Context, root *os.Root, target string, now time.Time) error {
	work, err := os.MkdirTemp(filepath.Dir(target), ".listsbackup-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(work)
	snapshot := filepath.Join(work, "lists.sqlite")
	manifest := backupManifest{Format: 1, Created: now.Format("2006-01-02T15:04:05")}
	hashes, err := snapshotRegisters(ctx, root.Name(), snapshot, &manifest)
	if err != nil {
		return err
	}
	part := filepath.Join(work, "archive")
	out, err := os.OpenFile(part, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	archive := zip.NewWriter(out)
	write := func(name string, source *os.File) error {
		w, err := archive.Create(name)
		if err == nil {
			_, err = io.Copy(w, source)
		}
		return errors.Join(err, source.Close())
	}
	err = func() error {
		file, err := os.Open(snapshot)
		if err != nil {
			return err
		}
		if err := write("lists.sqlite", file); err != nil {
			return err
		}
		for _, hash := range hashes {
			path, err := blobPath(hash)
			if err != nil {
				continue
			}
			file, err := openBlob(root, path)
			if errors.Is(err, fs.ErrNotExist) || errors.Is(err, fs.ErrInvalid) {
				continue
			}
			if err != nil {
				return err
			}
			if err := write(path, file); err != nil {
				return err
			}
			manifest.Blobs++
		}
		w, err := archive.Create("manifest.json")
		if err != nil {
			return err
		}
		return json.NewEncoder(w).Encode(manifest)
	}()
	if err := errors.Join(err, archive.Close(), out.Sync(), out.Close()); err != nil {
		return err
	}
	if err := os.Link(part, target); err != nil {
		return err
	}
	dir, err := os.Open(filepath.Dir(target))
	if err != nil {
		return err
	}
	return errors.Join(dir.Sync(), dir.Close())
}

func snapshotRegisters(ctx context.Context, source, snapshot string, manifest *backupManifest) ([]string, error) {
	source, err := filepath.Abs(filepath.Join(source, "lists.sqlite"))
	if err != nil {
		return nil, err
	}
	dst, err := filepath.Abs(snapshot)
	if err != nil {
		return nil, err
	}
	dsn := url.URL{Scheme: "file", Path: dst}
	db, err := sql.Open("sqlite3", dsn.String())
	if err != nil {
		return nil, err
	}
	defer db.Close()
	conn, err := db.Conn(ctx)
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	uri := url.URL{Scheme: "file", Path: source, RawQuery: "mode=ro"}
	if _, err := conn.ExecContext(ctx, `ATTACH DATABASE ? AS source`, uri.String()); err != nil {
		return nil, err
	}
	// One statement takes a consistent snapshot including committed WAL frames, without local metadata.
	if _, err := conn.ExecContext(ctx, `CREATE TABLE fields AS SELECT kind,id,field,value,stamp FROM source.fields`); err != nil {
		return nil, err
	}
	if err := conn.QueryRowContext(ctx, `SELECT count(*) FROM fields`).Scan(&manifest.Fields); err != nil {
		return nil, err
	}
	rows, err := conn.QueryContext(ctx, `SELECT DISTINCT json_extract(value,'$') AS hash FROM fields
		WHERE kind='attachment' AND field='sha256' AND json_valid(value) AND json_type(value)='text' ORDER BY hash`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var hashes []string
	for rows.Next() {
		var hash string
		if err := rows.Scan(&hash); err != nil {
			return nil, err
		}
		hashes = append(hashes, hash)
	}
	return hashes, rows.Err()
}
