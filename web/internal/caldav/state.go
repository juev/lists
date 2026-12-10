package caldav

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"encoding/json/jsontext"
	jsonv2 "encoding/json/v2"
	"io"
	"strings"
	"unicode/utf8"

	"github.com/juev/lists/web/internal/hlc"
)

type TaskRegisters map[string][2]json.RawMessage

type TaskState struct {
	Fields      TaskRegisters            `json:"f"`
	Attachments map[string]TaskRegisters `json:"a,omitempty"`
}

var orderedRegisterValues = jsonv2.WithMarshalers(jsonv2.MarshalFunc(func(raw json.RawMessage) ([]byte, error) {
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 || raw[0] != '{' && raw[0] != '[' {
		return raw, nil
	}
	if !jsontext.Value(raw).IsValid() {
		return nil, errInvalidCalendar
	}
	// Decode numeric tokens without rounding them to float64, then sort
	// object keys in Go's string order, which matches Rust's UTF-8 order.
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	var value any
	if err := decoder.Decode(&value); err != nil {
		return nil, err
	}
	numbers := jsonv2.WithMarshalers(jsonv2.MarshalFunc(func(n json.Number) ([]byte, error) {
		return []byte(n), nil
	}))
	return jsonv2.Marshal(value, jsonv2.Deterministic(true), numbers)
}))

func EncodeListState(fields TaskRegisters) (string, error) {
	data, err := jsonv2.Marshal(fields, jsonv2.Deterministic(true))
	return base64.StdEncoding.EncodeToString(data), err
}

func DecodeListState(value string) TaskRegisters {
	return decodeTaskRegisters(decodeStateBase64(value))
}

func decodeStateBase64(value string) []byte {
	value = strings.TrimSpace(value)
	if value == "" || strings.ContainsAny(value, "\r\n") {
		return nil
	}
	body, err := base64.StdEncoding.Strict().DecodeString(value)
	if err != nil || !utf8.Valid(body) {
		return nil
	}
	return body
}

func decodeTaskState(value string) *TaskState {
	body := decodeStateBase64(value)
	d := json.NewDecoder(bytes.NewReader(body))
	if token, err := d.Token(); err != nil || token != json.Delim('{') {
		return nil
	}
	var fields, attachments json.RawMessage
	for d.More() {
		key, err := d.Token()
		if err != nil {
			return nil
		}
		var discard json.RawMessage
		target := &discard
		switch key {
		case "f":
			target = &fields
		case "a":
			target = &attachments
		}
		if *target != nil || d.Decode(target) != nil {
			return nil
		}
	}
	if token, err := d.Token(); err != nil || token != json.Delim('}') {
		return nil
	}
	if _, err := d.Token(); err != io.EOF {
		return nil
	}
	state := &TaskState{Fields: decodeTaskRegisters(fields)}
	if state.Fields == nil {
		return nil
	}
	if attachments != nil {
		var byID map[string]json.RawMessage
		if json.Unmarshal(attachments, &byID) != nil || byID == nil {
			return nil
		}
		state.Attachments = make(map[string]TaskRegisters, len(byID))
		for id, raw := range byID {
			fields := decodeTaskRegisters(raw)
			if fields == nil {
				return nil
			}
			state.Attachments[id] = fields
		}
	}
	return state
}

func decodeTaskRegisters(raw json.RawMessage) TaskRegisters {
	var pairs map[string][]json.RawMessage
	if json.Unmarshal(raw, &pairs) != nil || pairs == nil {
		return nil
	}
	fields := make(TaskRegisters, len(pairs))
	for field, pair := range pairs {
		var stamp *string
		if len(pair) != 2 || json.Unmarshal(pair[1], &stamp) != nil || stamp == nil {
			return nil
		}
		if validRegisterKey(field) && hlc.Valid(*stamp) {
			fields[field] = [2]json.RawMessage(pair)
		}
	}
	return fields
}

func validRegisterKey(name string) bool { return name != "" && len(name) <= 200 }
