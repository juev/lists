//go:build js && wasm

package main

import (
	"strings"
	"syscall/js"

	"github.com/juev/lists/core/internal/hlc"
)

func main() {
	js.Global().Set("prepareRename", js.FuncOf(func(_ js.Value, args []js.Value) any {
		if len(args) != 4 || args[0].Type() != js.TypeString || args[1].Type() != js.TypeString || args[2].Type() != js.TypeString || args[3].Type() != js.TypeNumber {
			return nil
		}
		title, device, last := strings.TrimSpace(args[0].String()), args[1].String(), args[2].String()
		now := args[3].Float()
		if title == "" || !hlc.Valid(last) || !(now >= 0 && now < 1<<48) {
			return nil
		}
		clock := hlc.New(device, last)
		stamp := clock.Tick(uint64(now))
		if !hlc.Valid(stamp) {
			return nil
		}
		return []any{title, stamp}
	}))
	select {}
}
