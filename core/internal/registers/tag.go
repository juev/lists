package registers

import (
	"errors"
	"fmt"
	"strings"
	"unicode"
	"unicode/utf8"
)

const tagPrefix = "tag:"

// TagField preserves old multiword names when reading or copying registers.
func TagField(name string, typed bool) (string, error) {
	if name == "" || typed && strings.ContainsFunc(name, unicode.IsSpace) {
		return "", errors.New("a tag is one word")
	}
	if !utf8.ValidString(name) {
		return "", errors.New("invalid UTF-8 tag")
	}
	if len(name) > maxKeyBytes-len(tagPrefix) {
		return "", fmt.Errorf("a tag is longer than %d bytes", maxKeyBytes-len(tagPrefix))
	}
	return tagPrefix + name, nil
}
