package store

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode"
)

// ImportFile dispatches an upload by content. Its filename is only a CSV label.
func ImportFile(ctx context.Context, db *sql.DB, root *os.Root, name string, data []byte, now time.Time) (ImportReport, error) {
	zip := bytes.HasPrefix(data, []byte("PK"))
	if zip || bytes.HasPrefix(data, []byte("SQLite format 3\x00")) {
		f, err := os.CreateTemp("", "lists-upload-*")
		if err != nil {
			return ImportReport{}, err
		}
		defer os.Remove(f.Name())
		_, err = f.Write(data)
		if err = errors.Join(err, f.Close()); err != nil {
			return ImportReport{}, err
		}
		if zip {
			return Import2Do(ctx, db, root, f.Name(), now)
		}
		return ImportThings(ctx, db, f.Name(), now)
	}
	text := bytes.TrimLeftFunc(bytes.TrimLeft(data, "\ufeff"), unicode.IsSpace)
	if len(text) != 0 && (text[0] == '{' || text[0] == '[') {
		return ImportJSON(ctx, db, data, now)
	}
	name = strings.NewReplacer("/", "_", "\\", "_").Replace(name)
	if name == "" {
		name = "import"
	} else if ext := filepath.Ext(name); ext != name {
		name = strings.TrimSuffix(name, ext)
	}
	return ImportCSV(ctx, db, name, data, now)
}
