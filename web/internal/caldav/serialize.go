package caldav

import (
	"strings"
	"unicode/utf8"
)

// SerializeCalendar writes raw properties and folds lines at UTF-8 boundaries.
func SerializeCalendar(calendar *Component) (string, error) {
	if calendar == nil || !strings.EqualFold(calendar.Name, "VCALENDAR") {
		return "", errInvalidCalendar
	}
	var out strings.Builder
	line := func(value string) bool {
		if len(value) > maxObjectSize-out.Len()-2 || !utf8.ValidString(value) || strings.ContainsAny(value, "\r\n\x00") {
			return false
		}
		for width := 75; len(value) > width; width = 74 {
			cut := width
			for !utf8.RuneStart(value[cut]) {
				cut--
			}
			out.WriteString(value[:cut])
			out.WriteString("\r\n ")
			value = value[cut:]
		}
		out.WriteString(value)
		out.WriteString("\r\n")
		return out.Len() <= maxObjectSize
	}
	remaining := maxCalendarParts
	var write func(*Component, int) bool
	write = func(c *Component, depth int) bool {
		if c == nil || depth > maxCalendarDepth || remaining < 2 || !validToken(c.Name) || !line("BEGIN:"+c.Name) {
			return false
		}
		remaining -= 2
		for _, p := range c.Properties {
			remaining -= 1 + len(p.Params)
			if remaining < 0 || strings.EqualFold(p.Name, "BEGIN") || strings.EqualFold(p.Name, "END") {
				return false
			}
			var text strings.Builder
			text.WriteString(p.Name)
			for _, param := range p.Params {
				text.WriteByte(';')
				text.WriteString(param.Name)
				text.WriteByte('=')
				text.WriteString(param.Value)
			}
			text.WriteByte(':')
			text.WriteString(p.Value)
			encoded := text.String()
			parsed, ok := parseProperty(encoded, len(p.Params))
			if !ok || !strings.EqualFold(parsed.Name, p.Name) || parsed.Value != p.Value || len(parsed.Params) != len(p.Params) {
				return false
			}
			for i, param := range p.Params {
				if !strings.EqualFold(parsed.Params[i].Name, param.Name) || parsed.Params[i].Value != param.Value {
					return false
				}
			}
			if !line(encoded) {
				return false
			}
		}
		for _, child := range c.Children {
			if !write(child, depth+1) {
				return false
			}
		}
		return line("END:" + c.Name)
	}
	if !write(calendar, 1) {
		return "", errInvalidCalendar
	}
	return out.String(), nil
}
