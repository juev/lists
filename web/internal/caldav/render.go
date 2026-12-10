package caldav

import (
	"encoding/base64"
	"encoding/json"
	jsonv2 "encoding/json/v2"
	"maps"
	"slices"
	"strings"
	"time"
	"unicode"
)

var escapeText = strings.NewReplacer(`\`, `\\`, ";", `\;`, ",", `\,`, "\n", `\n`, "\r", "")

// RenderTask replaces the managed VTODO properties and leaves other components intact.
func RenderTask(uid string, state TaskState, base *Component, now time.Time, blobs map[string][]byte) (*Component, error) {
	if !validRegisterKey(uid) || strings.ContainsFunc(uid, unicode.IsControl) {
		return nil, errInvalidCalendar
	}
	todo := Component{Name: "VTODO"}
	root := Component{Name: "VCALENDAR", Properties: []Property{
		{Name: "VERSION", Value: "2.0"}, {Name: "PRODID", Value: "-//org.evsyukov//Lists//EN"},
	}, Children: []*Component{&todo}}
	var foreignRule bool
	if base != nil {
		existing := ReadTask(base, now.Location())
		if base.Name != "VCALENDAR" || existing == nil || existing.UID != uid {
			return nil, errInvalidCalendar
		}
		foreignRule = existing.ForeignRR
		root = *base
		root.Children = slices.Clone(base.Children)
		for i, child := range root.Children {
			if child.Name == "VTODO" {
				todo = *child
				todo.Properties = slices.Clone(child.Properties)
				root.Children[i] = &todo
				break
			}
		}
	}
	text := func(name string) string {
		var value string
		_ = json.Unmarshal(state.Fields[name][0], &value)
		return value
	}
	set := func(name, value string, params ...Parameter) {
		todo.Properties = slices.DeleteFunc(todo.Properties, func(p Property) bool { return p.Name == name })
		if value != "" || name == "SUMMARY" {
			todo.Properties = append(todo.Properties, Property{Name: name, Value: value, Params: params})
		}
	}
	stamp := now.UTC().Format("20060102T150405Z")
	set("UID", uid)
	set("DTSTAMP", stamp)
	set("LAST-MODIFIED", stamp)
	if !slices.ContainsFunc(todo.Properties, func(p Property) bool { return p.Name == "CREATED" }) {
		set("CREATED", stamp)
	}
	set("SUMMARY", escapeText.Replace(text("title")))
	set("DESCRIPTION", escapeText.Replace(text("notes")))
	for _, date := range [][2]string{{"DTSTART", "start"}, {"DUE", "due"}} {
		value := text(date[1])
		if day, err := time.Parse(time.DateOnly, value); err == nil {
			set(date[0], day.Format("20060102"), Parameter{"VALUE", "DATE"})
		} else if moment, err := time.Parse("2006-01-02T15:04", value); err == nil {
			set(date[0], moment.Format("20060102T150405"))
		} else {
			set(date[0], "")
		}
	}
	var priority int
	_ = json.Unmarshal(state.Fields["priority"][0], &priority)
	set("PRIORITY", [...]string{"", "9", "5", "1"}[min(3, max(0, priority))])
	var tags []string
	for key, pair := range state.Fields {
		if tag, ok := strings.CutPrefix(key, "tag:"); ok && tag != "" && validRegisterKey(key) && strings.TrimSpace(string(pair[0])) == "true" {
			tags = append(tags, tag)
		}
	}
	slices.Sort(tags)
	for i := range tags {
		tags[i] = escapeText.Replace(tags[i])
	}
	set("CATEGORIES", strings.Join(tags, ","))
	var repeat *Repeat
	if json.Unmarshal(state.Fields["repeat"][0], &repeat) != nil {
		repeat = nil
	}
	if rule := repeat.RRule(); rule != "" || !foreignRule {
		set("RRULE", rule)
	}
	status, percent, completion := "NEEDS-ACTION", "", ""
	if done := text("done"); done != "" {
		status, percent = "COMPLETED", "100"
		if done == text("wont") {
			status, percent = "CANCELLED", ""
		}
		if moment, err := time.ParseInLocation("2006-01-02T15:04", done, now.Location()); err == nil {
			completion = moment.UTC().Format("20060102T150405Z")
		}
	}
	set("STATUS", status)
	set("COMPLETED", completion)
	set("PERCENT-COMPLETE", percent)
	todo.Properties = slices.DeleteFunc(todo.Properties, func(p Property) bool {
		if p.Name != "RELATED-TO" {
			return false
		}
		i := slices.IndexFunc(p.Params, func(a Parameter) bool { return a.Name == "RELTYPE" })
		return i < 0 || strings.EqualFold(strings.Trim(p.Params[i].Value, `"`), "PARENT")
	})
	if parent := text("parent"); parent != "" {
		todo.Properties = append(todo.Properties, Property{Name: "RELATED-TO", Value: parent, Params: []Parameter{{"RELTYPE", "PARENT"}}})
	}
	todo.Properties = slices.DeleteFunc(todo.Properties, func(p Property) bool {
		_, managed := attachmentDigest(p)
		return managed
	})
	for _, digest := range slices.Sorted(maps.Keys(blobs)) {
		todo.Properties = append(todo.Properties, Property{Name: "ATTACH", Value: base64.StdEncoding.EncodeToString(blobs[digest]),
			Params: []Parameter{{"ENCODING", "BASE64"}, {"VALUE", "BINARY"}, {"X-LISTS-SHA256", digest}}})
	}
	if state.Fields == nil {
		state.Fields = TaskRegisters{}
	}
	// Match Rust's ordered JSON objects inside register values as well as the
	// register names. Both clients compare the serialized X-LISTS-STATE.
	body, err := jsonv2.Marshal(state, jsonv2.Deterministic(true), orderedRegisterValues)
	if err != nil {
		return nil, err
	}
	set("X-LISTS-STATE", base64.StdEncoding.EncodeToString(body))
	return &root, nil
}
