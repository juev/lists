package caldav

import (
	"errors"
	"strings"
	"unicode/utf8"
)

type Parameter struct{ Name, Value string }

type Property struct {
	Name, Value string
	Params      []Parameter
}

type Component struct {
	Name       string
	Properties []Property
	Children   []*Component
}

var errInvalidCalendar = errors.New("malformed iCalendar object")

const maxCalendarDepth, maxCalendarParts = 32, 65536

// ParseCalendar keeps foreign properties, their raw parameters and values, and nested components.
func ParseCalendar(text string) (*Component, error) {
	if len(text) > maxObjectSize || !utf8.ValidString(text) {
		return nil, errInvalidCalendar
	}
	var root *Component
	var stack []*Component
	// shortcut: cap parsed entries, switch to streaming before supporting larger object trees.
	remaining := maxCalendarParts
	consume := func(line string) bool {
		if remaining == 0 {
			return false
		}
		p, ok := parseProperty(line, remaining-1)
		if !ok {
			return false
		}
		remaining -= 1 + len(p.Params)
		switch p.Name {
		case "BEGIN":
			if len(p.Params) != 0 || !validToken(p.Value) || len(stack) == maxCalendarDepth {
				return false
			}
			next := &Component{Name: strings.ToUpper(p.Value)}
			if len(stack) == 0 {
				if root != nil || next.Name != "VCALENDAR" {
					return false
				}
				root = next
			} else {
				parent := stack[len(stack)-1]
				parent.Children = append(parent.Children, next)
			}
			stack = append(stack, next)
		case "END":
			if len(p.Params) != 0 || len(stack) == 0 || !strings.EqualFold(p.Value, stack[len(stack)-1].Name) {
				return false
			}
			stack = stack[:len(stack)-1]
		default:
			if len(stack) == 0 {
				return false
			}
			current := stack[len(stack)-1]
			current.Properties = append(current.Properties, p)
		}
		return true
	}
	var line strings.Builder
	for raw := range strings.SplitSeq(text, "\n") {
		raw = strings.TrimSuffix(raw, "\r")
		if strings.ContainsAny(raw, "\x00\r") {
			return nil, errInvalidCalendar
		}
		if len(raw) > 0 && (raw[0] == ' ' || raw[0] == '	') {
			if line.Len() == 0 {
				return nil, errInvalidCalendar
			}
			line.WriteString(raw[1:])
			continue
		}
		if line.Len() > 0 && !consume(line.String()) {
			return nil, errInvalidCalendar
		}
		line.Reset()
		line.WriteString(raw)
	}
	if line.Len() > 0 && !consume(line.String()) || root == nil || len(stack) != 0 {
		return nil, errInvalidCalendar
	}
	return root, nil
}

func parseProperty(line string, maxParams int) (Property, bool) {
	var prop Property
	var quoted bool
	start := 0
	for i := range len(line) {
		ch := line[i]
		if ch == '"' {
			quoted = !quoted
		}
		if quoted || ch != ':' && ch != ';' {
			continue
		}
		part := line[start:i]
		if start == 0 {
			if !validToken(part) {
				return Property{}, false
			}
			prop.Name = strings.ToUpper(part)
		} else {
			name, value, ok := strings.Cut(part, "=")
			if !ok || !validToken(name) || len(prop.Params) == maxParams {
				return Property{}, false
			}
			prop.Params = append(prop.Params, Parameter{strings.ToUpper(name), value})
		}
		if ch == ':' {
			prop.Value = line[i+1:]
			return prop, true
		}
		start = i + 1
	}
	return Property{}, false
}

func validToken(text string) bool {
	for _, r := range text {
		if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-') {
			return false
		}
	}
	return text != ""
}
