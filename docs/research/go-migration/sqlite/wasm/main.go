//go:build wasip1

package main

import (
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	"github.com/juev/lists/core/internal/hlc"
)

const fixture = "/fixture/lists.sqlite"

//go:wasmimport lists count_report
func countReport() int32

//go:wasmimport lists set_probe
func setProbe(value int32) int32

//go:wasmimport lists read_clock
func readClock(device *[hlc.DeviceIDLen]byte, last *[30]byte) bool

//go:wasmimport lists set_title
func setTitle(title, stamp string) bool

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

//go:wasmexport renameReport
func renameReport(blank bool) bool {
	input := "  Квартальный отчёт — WASM  "
	if blank {
		input = " \t "
	}
	title := strings.TrimSpace(input)
	if title == "" {
		return false
	}
	var device [hlc.DeviceIDLen]byte
	var last [30]byte
	if !readClock(&device, &last) || !hlc.Valid(string(last[:])) {
		return false
	}
	clock := hlc.New(string(device[:]), string(last[:]))
	stamp := clock.Tick(uint64(time.Now().UnixMilli()))
	return hlc.Valid(stamp) && setTitle(title, stamp)
}

func main() {}
