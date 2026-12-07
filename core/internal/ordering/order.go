// Package ordering generates the fractional sort keys shared by Lists clients.
package ordering

import "strings"

const digits = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"

// Between returns a key between the bounds. Empty strings mean unbounded.
// A reversed, equal, or malformed upper bound is treated as unbounded.
func Between(lo, hi string) string {
	open := hi <= lo || strings.HasSuffix(hi, "0") || strings.Trim(hi, digits) != ""
	out := make([]byte, 0, len(lo)+1)
	for i := 0; ; i++ {
		a, b := digitAt(lo, i), len(digits)
		if !open {
			b = digitAt(hi, i)
		}
		if b > a+1 {
			return string(append(out, digits[(a+b)/2]))
		}
		out = append(out, digits[a])
		open = open || b == a+1
	}
}

func digitAt(key string, i int) int {
	if i >= len(key) {
		return 0
	}
	return max(strings.IndexByte(digits, key[i]), 0)
}
