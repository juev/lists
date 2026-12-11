package main

// #include <stdlib.h>
import "C"

import (
	"context"
	"database/sql"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"time"

	"github.com/juev/lists/core/internal/store"
	_ "github.com/mattn/go-sqlite3"
)

//export ListsGoRename
func ListsGoRename(path, id, title *C.char) C.int {
	if path == nil || id == nil || title == nil || !filepath.IsAbs(C.GoString(path)) {
		return 1
	}
	dsn := (&url.URL{Scheme: "file", Path: C.GoString(path), RawQuery: "mode=rw&_txlock=immediate&_busy_timeout=5000&_foreign_keys=on"}).String()
	db, err := sql.Open("sqlite3", dsn)
	if err == nil {
		defer db.Close()
		err = store.RenameTask(context.Background(), db, C.GoString(id), C.GoString(title), time.Now())
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	return 0
}

func main() {}
