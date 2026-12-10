package caldav

import (
	"bytes"
	"crypto/sha256"
	"io"
	"slices"
	"strings"
)

// Fingerprint compares parsed objects independent of ordering and write timestamps.
func Fingerprint(c *Component) [sha256.Size]byte {
	var parts [][1 + sha256.Size]byte
	for _, p := range c.Properties {
		switch p.Name {
		case "DTSTAMP", "LAST-MODIFIED", "CREATED", "PRODID", "SEQUENCE":
			continue
		}
		params := slices.Clone(p.Params)
		slices.SortFunc(params, func(a, b Parameter) int {
			if a.Name != b.Name {
				return strings.Compare(a.Name, b.Name)
			}
			return strings.Compare(a.Value, b.Value)
		})
		h := sha256.New()
		io.WriteString(h, p.Name+"\x00")
		for _, param := range params {
			io.WriteString(h, param.Name+"\x00"+param.Value+"\x00")
		}
		io.WriteString(h, "\x00")
		io.WriteString(h, p.Value)
		var entry [1 + sha256.Size]byte
		entry[0] = 'p'
		h.Sum(entry[:1])
		parts = append(parts, entry)
	}
	for _, child := range c.Children {
		var entry [1 + sha256.Size]byte
		entry[0] = 'c'
		fp := Fingerprint(child)
		copy(entry[1:], fp[:])
		parts = append(parts, entry)
	}
	slices.SortFunc(parts, func(a, b [1 + sha256.Size]byte) int { return bytes.Compare(a[:], b[:]) })
	h := sha256.New()
	io.WriteString(h, c.Name+"\x00")
	for _, entry := range parts {
		h.Write(entry[:])
	}
	var sum [sha256.Size]byte
	h.Sum(sum[:0])
	return sum
}
