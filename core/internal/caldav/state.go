package caldav

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"io"
	"strings"
	"unicode/utf8"

	"github.com/juev/lists/core/internal/hlc"
	"github.com/juev/lists/core/internal/registers"
)

type TaskRegisters map[string][2]json.RawMessage

type TaskState struct {
	Fields      TaskRegisters            `json:"f"`
	Attachments map[string]TaskRegisters `json:"a,omitempty"`
}

// DecodeListState reads the register map used in the CalDAV collection property.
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
		if registers.ValidKey(field) && hlc.Valid(*stamp) {
			fields[field] = [2]json.RawMessage(pair)
		}
	}
	return fields
}
