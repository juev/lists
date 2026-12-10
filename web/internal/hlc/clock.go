// Package hlc implements Lists' lexically ordered hybrid logical clock.
package hlc

import (
	"fmt"
	"strconv"
	"strings"
)

const DeviceIDLen = 12

func ValidDeviceID(device string) bool {
	return Valid("000000000000-0000-" + device)
}

type Clock struct {
	ms      uint64
	counter uint32
	device  string
}

func New(device, last string) Clock {
	c := Clock{device: device}
	c.Observe(last)
	return c
}

func (c *Clock) Device() string { return c.device }

func (c *Clock) Tick(nowMS uint64) string {
	switch {
	case nowMS > c.ms:
		c.ms, c.counter = nowMS, 0
	case c.counter == 0xffff:
		c.ms, c.counter = c.ms+1, 0
	default:
		c.counter++
	}
	return fmt.Sprintf("%012x-%04x-%s", c.ms, c.counter, c.device)
}

func (c *Clock) Observe(stamp string) {
	msText, rest, _ := strings.Cut(stamp, "-")
	counterText, _, _ := strings.Cut(rest, "-")
	// Rust's unsigned radix parser accepts an optional plus on local restore.
	ms, msErr := strconv.ParseUint(strings.TrimPrefix(msText, "+"), 16, 64)
	counter, counterErr := strconv.ParseUint(strings.TrimPrefix(counterText, "+"), 16, 32)
	if msErr == nil && counterErr == nil && (ms > c.ms || ms == c.ms && uint32(counter) > c.counter) {
		c.ms, c.counter = ms, uint32(counter)
	}
}

// Valid admits only canonical wire stamps so string comparisons preserve order.
func Valid(stamp string) bool {
	if len(stamp) != 18+DeviceIDLen || stamp[12] != '-' || stamp[17] != '-' {
		return false
	}
	for i := range len(stamp) {
		if i == 12 || i == 17 {
			continue
		}
		b := stamp[i]
		if !(b >= '0' && b <= '9' || b >= 'a' && b <= 'f') {
			return false
		}
	}
	return true
}
