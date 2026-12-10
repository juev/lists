package store

import (
	"bytes"
	"encoding/json"
	"encoding/json/jsontext"
	jsonv2 "encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"math"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

// ImportList embeds the export fields, retaining whether optional settings were supplied.
type ImportList struct {
	ExportList
	HasSort, HasShowDone, HasDefaultPriority, HasDefaultDue, HasArchived bool
}

type ImportTask struct {
	ExportTask
	HasList bool
}

// ImportJSON is the parsed Lists v1 input. Attachment metadata is counted, not retained.
type ImportJSON struct {
	Lists              []ImportList
	Tasks              []ImportTask
	Filters            []ExportFilter
	SkippedAttachments int
}

// Import error categories that callers can check without exposing parser details.
var (
	ErrImportUTF8         = errors.New("the file is not UTF-8 text")
	ErrImportFormat       = errors.New("unknown import format: expected Lists JSON")
	ErrImportNewerVersion = errors.New("newer Lists JSON version")
)

type importVersionError struct{ version uint64 }

func (e importVersionError) Error() string {
	return fmt.Sprintf("the export uses version %d of the format, this version understands version %d; update the app", e.version, exportVersion)
}

func (e importVersionError) Is(target error) bool {
	return target == ErrImportNewerVersion && e.version > exportVersion
}

// DecodeImportJSON validates the envelope before any writes. Inside v1, follow the
// reference's handling of absent or ill-typed fields, including unrecognized rules.
func DecodeImportJSON(data []byte) (ImportJSON, error) {
	if !utf8.Valid(data) {
		return ImportJSON{}, ErrImportUTF8
	}
	for len(data) >= 3 && bytes.HasPrefix(data, []byte("\ufeff")) {
		data = data[3:]
	}
	data = bytes.TrimLeftFunc(data, unicode.IsSpace)
	allowDuplicateNames := jsontext.AllowDuplicateNames(true) // serde reads objects as maps
	if err := validateImportJSON(jsontext.NewDecoder(bytes.NewReader(data), allowDuplicateNames)); err != nil {
		return ImportJSON{}, fmt.Errorf("not valid Lists JSON: %w", err)
	}
	if data[0] != '{' {
		return ImportJSON{}, ErrImportFormat
	}
	var root map[string]json.RawMessage
	if err := jsonv2.Unmarshal(data, &root, allowDuplicateNames); err != nil {
		return ImportJSON{}, fmt.Errorf("not valid Lists JSON: %w", err)
	}
	if importValue[string](root["format"]) != exportFormat {
		return ImportJSON{}, ErrImportFormat
	}
	version, err := strconv.ParseUint(string(root["version"]), 10, 64)
	if err != nil {
		version = 0
	}
	if version != exportVersion {
		return ImportJSON{}, importVersionError{version: version}
	}
	var out ImportJSON
	objects := func(key string) []json.RawMessage { return importValue[[]json.RawMessage](root[key]) }
	for _, row := range objects("lists") {
		f := importValue[map[string]json.RawMessage](row)
		id := importOptional[string](f["id"])
		if id == nil || *id == "inbox" {
			continue
		}
		out.Lists = append(out.Lists, ImportList{
			ExportList: ExportList{
				ID: *id, Name: importValue[string](f["name"]), Color: importValue[string](f["color"]),
				Icon: importValue[string](f["icon"]), Sort: exportSort(importValue[string](f["sort"])),
				ShowDone: importValue[bool](f["showDone"]), DefaultDueToday: importValue[bool](f["defaultDueToday"]),
				DefaultPriority: importValue[string](f["defaultPriority"]), Archived: importValue[bool](f["archived"]),
			},
			HasSort: importOptional[string](f["sort"]) != nil, HasShowDone: importOptional[bool](f["showDone"]) != nil,
			HasDefaultPriority: importOptional[string](f["defaultPriority"]) != nil,
			HasDefaultDue:      importOptional[bool](f["defaultDueToday"]) != nil, HasArchived: importOptional[bool](f["archived"]) != nil,
		})
	}
	for _, row := range objects("tasks") {
		f := importValue[map[string]json.RawMessage](row)
		id := importOptional[string](f["id"])
		if id == nil {
			continue
		}
		out.SkippedAttachments += len(importValue[[]json.RawMessage](f["attachments"]))
		task := ExportTask{
			ID: *id, List: importValue[string](f["list"]), Parent: importOptional[string](f["parent"]),
			Title: importValue[string](f["title"]), Notes: importValue[string](f["notes"]),
			Start: importOptional[string](f["start"]), Due: importOptional[string](f["due"]), Remind: importOptional[string](f["remind"]),
			Priority: importValue[string](f["priority"]), Repeat: importRepeat(f["repeat"]),
			Done: importOptional[string](f["done"]), Wont: importValue[bool](f["wontDo"]), Project: importValue[bool](f["project"]),
		}
		for _, tag := range importValue[[]json.RawMessage](f["tags"]) {
			if name := importOptional[string](tag); name != nil {
				task.Tags = append(task.Tags, *name)
			}
		}
		out.Tasks = append(out.Tasks, ImportTask{ExportTask: task, HasList: importOptional[string](f["list"]) != nil})
	}
	for _, row := range objects("filters") {
		f := importValue[map[string]json.RawMessage](row)
		id, name := importOptional[string](f["id"]), importOptional[string](f["name"])
		if id == nil || name == nil {
			continue
		}
		if spec, err := NormalizeFilter(f["spec"]); err == nil {
			out.Filters = append(out.Filters, ExportFilter{ID: *id, Name: *name, Spec: spec})
		}
	}
	return out, nil
}

func validateImportJSON(d *jsontext.Decoder) error {
	for {
		t, err := d.ReadToken()
		if err != nil {
			return err
		}
		// Validate even numbers that won't survive into the decoded object.
		if t.Kind() == '0' && !importNumberFits(t.String()) {
			return errors.New("number out of range")
		}
		if d.StackDepth() == 0 {
			break
		}
	}
	if _, err := d.ReadToken(); err != io.EOF {
		if err != nil {
			return err
		}
		return errors.New("extra value after the JSON document")
	}
	return nil
}

// The token is already valid JSON. Check only overflow, using serde_json 1.0.157's
// default u64 significand and decimal power, not its value or rounded precision.
// Parsing directly as float64 disagrees at the upper edge (e.g. 1.7976931348623158e308).
func importNumberFits(raw string) bool {
	mantissa, exponent := strings.TrimPrefix(raw, "-"), ""
	if i := strings.IndexAny(mantissa, "eE"); i >= 0 {
		mantissa, exponent = mantissa[:i], mantissa[i+1:]
	}
	scale := int64(len(mantissa))
	if dot := strings.IndexByte(mantissa, '.'); dot >= 0 {
		scale = int64(dot)
	}
	var significand uint64
	for i := range len(mantissa) {
		if mantissa[i] == '.' {
			continue
		}
		digit := uint64(mantissa[i] - '0')
		if significand > (math.MaxUint64-digit)/10 {
			break
		}
		significand = significand*10 + digit
		scale--
	}
	if significand == 0 {
		return true
	}
	if exponent != "" {
		exp, err := strconv.ParseInt(exponent, 10, 32)
		if err != nil || exp == math.MinInt32 {
			return exponent[0] == '-' // serde accepts underflow; positive overflow is an error.
		}
		scale += exp
	}
	if scale <= 0 {
		return true
	}
	// Match serde's table of rounded decimal powers, not math.Pow10 products.
	pow, err := strconv.ParseFloat("1e"+strconv.FormatInt(scale, 10), 64)
	return err == nil && !math.IsInf(float64(significand)*pow, 0)
}

func importRepeat(raw json.RawMessage) *RepeatRule {
	fields := importValue[map[string]json.RawMessage](raw)
	if fields["freq"] == nil || fields["interval"] == nil {
		return nil
	}
	// The stored reader uses Go's case-insensitive struct decoder. Only exact
	// serde field names in this file can be passed to it.
	for field := range fields {
		switch field {
		case "freq", "interval", "weekdays", "monthday", "nth", "nth_weekday", "from_done", "count", "until":
		default:
			delete(fields, field)
		}
	}
	canonical, err := json.Marshal(fields)
	if err != nil {
		return nil
	}
	return parseStoredRepeat(string(canonical))
}

func importOptional[T any](raw json.RawMessage) *T {
	var value *T
	if json.Unmarshal(raw, &value) != nil {
		return nil
	}
	return value
}

func importValue[T any](raw json.RawMessage) T {
	if value := importOptional[T](raw); value != nil {
		return *value
	}
	var zero T
	return zero
}
