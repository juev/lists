package store

import (
	"bytes"
	"encoding/xml"
	"io"
	"math"
	"slices"
	"strconv"
	"strings"
	"time"
)

// thingsPlist reads the XML value types used by Things repeat templates.
func thingsPlist(raw []byte) any {
	d := xml.NewDecoder(bytes.NewReader(raw))
	var next func(int) (any, bool)
	next = func(depth int) (any, bool) {
		// A repeat template is only a few levels deep; refuse pathological nesting.
		if depth > 32 {
			return nil, false
		}
		for {
			token, err := d.Token()
			if err != nil {
				return nil, false
			}
			switch token := token.(type) {
			case xml.CharData:
				if len(bytes.TrimSpace(token)) != 0 {
					return nil, false
				}
			case xml.EndElement:
				return nil, true
			case xml.StartElement:
				switch token.Name.Local {
				case "plist":
					value, ok := next(depth + 1)
					if !ok || value == nil {
						return nil, false
					}
					end, ok := next(depth + 1)
					return value, ok && end == nil
				case "dict":
					obj := map[string]any{}
					for {
						key, ok := next(depth + 1)
						if !ok || key == nil {
							return obj, ok
						}
						k, ok := key.(plistKey)
						if !ok {
							return nil, false
						}
						value, ok := next(depth + 1)
						if !ok || value == nil {
							return nil, false
						}
						obj[string(k)] = value
					}
				case "array":
					arr := []any{}
					for {
						value, ok := next(depth + 1)
						if !ok || value == nil {
							return arr, ok
						}
						arr = append(arr, value)
					}
				default:
					var text string
					if d.DecodeElement(&text, &token) != nil {
						return nil, false
					}
					switch token.Name.Local {
					case "key":
						return plistKey(text), true
					case "string":
						return text, true
					case "true":
						return true, true
					case "false":
						return false, true
					case "integer":
						n, err := strconv.ParseInt(strings.TrimSpace(text), 10, 64)
						return n, err == nil
					case "real":
						n, err := strconv.ParseFloat(strings.TrimSpace(text), 64)
						return n, err == nil && !math.IsNaN(n) && !math.IsInf(n, 0)
					default:
						return nil, false
					}
				}
			}
		}
	}
	value, ok := next(0)
	if !ok || value == nil {
		return nil
	}
	for {
		token, err := d.Token()
		if err == io.EOF {
			return value
		}
		if err != nil {
			return nil
		}
		switch t := token.(type) {
		case xml.Comment, xml.ProcInst:
		case xml.CharData:
			if len(bytes.TrimSpace(t)) != 0 {
				return nil
			}
		default:
			return nil
		}
	}
}

type plistKey string

func thingsRepeat(value any) *repeat {
	v, _ := value.(map[string]any)
	integer := func(k string) int64 { n, _ := v[k].(int64); return n }
	if integer("rc") != 0 || integer("ts") != 0 {
		return nil
	}
	interval := integer("fa")
	if interval < 1 || interval > 999 {
		return nil
	}
	n := uint32(interval)
	rule := &repeat{Interval: &n, FromDone: integer("tp") == 1}
	offsets, _ := v["of"].([]any)
	switch integer("fu") {
	case 16:
		rule.Freq = "daily"
	case 256:
		rule.Freq = "weekly"
		for _, raw := range offsets {
			offset, _ := raw.(map[string]any)
			d, ok := offset["wd"].(int64)
			if !ok || len(offset) != 1 || d < 0 || d > 6 {
				return nil
			}
			if d == 0 {
				d = 7
			}
			rule.Weekdays = append(rule.Weekdays, uint32(d))
		}
		slices.Sort(rule.Weekdays)
		rule.Weekdays = slices.Compact(rule.Weekdays)
	case 8:
		rule.Freq = "monthly"
		if len(offsets) != 1 {
			return nil
		}
		offset, _ := offsets[0].(map[string]any)
		d, ok := offset["dy"].(int64)
		if !ok || len(offset) != 1 || d < 0 || d > 30 {
			return nil
		}
		day := uint32(d + 1)
		rule.Monthday = &day
	case 4:
		rule.Freq = "yearly"
		if len(offsets) > 1 {
			return nil
		}
		for _, raw := range offsets {
			offset, ok := raw.(map[string]any)
			if !ok {
				return nil
			}
			for k := range offset {
				if k != "dy" && k != "mo" {
					return nil
				}
			}
		}
	default:
		return nil
	}
	const never = 64092211200
	end := float64(never)
	switch v := v["ed"].(type) {
	case int64:
		end = float64(v)
	case float64:
		end = v
	}
	if end < never && end >= float64(time.Date(0, 1, 1, 0, 0, 0, 0, time.UTC).Unix()) {
		date := time.Unix(int64(end), 0).UTC().Format(dateLayout)
		rule.Until = &date
	}
	return rule
}
