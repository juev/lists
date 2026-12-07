//go:build wasip1 && direct

package main

import (
	"database/sql"
	"errors"
	"fmt"
	"os"

	sqlite3 "github.com/ncruces/go-sqlite3"
	_ "github.com/ncruces/go-sqlite3/driver"
)

//go:wasmexport guestWAL
func guestWAL() int32 {
	db, err := sql.Open("sqlite3", "file:"+fixture+"?mode=rw")
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return -1
	}
	var mode string
	queryErr := db.QueryRow("PRAGMA journal_mode").Scan(&mode)
	if err := db.Close(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		return -1
	}
	var sqliteCode sqlite3.ExtendedErrorCode
	if errors.As(queryErr, &sqliteCode) {
		return int32(sqliteCode)
	}
	if queryErr != nil || mode != "wal" {
		fmt.Fprintln(os.Stderr, mode, queryErr)
		return -1
	}
	return 0
}
