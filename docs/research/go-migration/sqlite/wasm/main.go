//go:build wasip1

package main

import (
	"errors"
	"fmt"
	"io"
	"os"
)

const fixture = "/fixture/lists.sqlite"

//go:wasmimport lists count_report
func countReport() int32

//go:wasmimport lists set_probe
func setProbe(value int32) int32

//go:wasmexport readSQLiteHeader
func readSQLiteHeader() int32 {
	file, err := os.Open(fixture)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 0
	}
	var header [16]byte
	_, err = io.ReadFull(file, header[:])
	if closeErr := file.Close(); err != nil || closeErr != nil {
		fmt.Fprintln(os.Stderr, errors.Join(err, closeErr))
		return 0
	}
	if string(header[:]) != "SQLite format 3\x00" {
		return 0
	}
	return 1
}

//go:wasmexport hostRoundTrip
func hostRoundTrip() int32 {
	if countReport() == 1 && setProbe(42) == 0 {
		return 1
	}
	return 0
}

func main() {}
