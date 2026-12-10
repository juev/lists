// Package syncwire encodes plaintext Lists logs and reads logs and snapshots (S8, S46).
package syncwire

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"encoding/json/jsontext"
	json "encoding/json/v2"
	"errors"
	"fmt"
	"io"
)

const Format = 2
const MaxSequence = 9_999_999_999 // Rust readers require ten digits in a file name.
const maxBatchSize = 64 << 20

type Header struct {
	Version uint32            `json:"v"`
	Device  string            `json:"device"`
	Seq     uint64            `json:"seq"`
	Count   int               `json:"count"`
	Covers  map[string]uint64 `json:"covers,omitempty"`
}

type Change struct {
	Kind  string         `json:"k"`
	ID    string         `json:"i"`
	Field string         `json:"f"`
	Value jsontext.Value `json:"v"`
	Stamp string         `json:"t"`
}

type Batch struct {
	Header  Header
	Changes []Change
}

// Decode returns a complete batch or an error. Applying registers and advancing
// a device cursor are decisions for the caller, after the whole file is known.
func Decode(data []byte) (Batch, error) {
	var input io.Reader = bytes.NewReader(data)
	if bytes.HasPrefix(data, []byte{0x1f, 0x8b}) {
		gz, err := gzip.NewReader(input)
		if err != nil {
			return Batch{}, err
		}
		defer gz.Close()
		gz.Multistream(false)
		input = gz
	}
	// shortcut: bound inflated snapshots until batches can be staged without
	// holding all changes in memory.
	limited := &io.LimitedReader{R: input, N: maxBatchSize + 1}
	r := bufio.NewReader(limited)
	var batch Batch
	fields, err := readLine(r, &batch.Header, "v", "device", "seq", "count")
	if err != nil {
		return Batch{}, fmt.Errorf("sync header: %w", err)
	}
	if batch.Header.Version < 1 || batch.Header.Version > Format || batch.Header.Count < 0 {
		return Batch{}, errors.New("unsupported sync version or invalid change count")
	}
	if raw, ok := fields["covers"]; ok {
		var covers map[string]*uint64
		if err := json.Unmarshal(raw, &covers); err != nil || covers == nil {
			return Batch{}, errors.New("invalid snapshot coverage")
		}
		for _, sequence := range covers {
			if sequence == nil {
				return Batch{}, errors.New("null snapshot sequence")
			}
		}
	}
	for i := 0; i < batch.Header.Count; i++ {
		var change Change
		if _, err := readLine(r, &change, "k", "i", "f", "t"); err != nil {
			return Batch{}, fmt.Errorf("sync change %d: %w", i+1, err)
		}
		if len(change.Value) == 0 {
			return Batch{}, fmt.Errorf("sync change %d is missing its value", i+1)
		}
		batch.Changes = append(batch.Changes, change)
	}
	// Reading through EOF verifies the checksum of a compressed snapshot.
	if _, err := r.ReadByte(); err != io.EOF {
		if err == nil {
			err = errors.New("more changes than the header declared")
		}
		return Batch{}, err
	}
	if limited.N == 0 {
		return Batch{}, errors.New("decoded batch exceeds size limit")
	}
	return batch, nil
}

func readLine(r *bufio.Reader, value any, required ...string) (map[string]jsontext.Value, error) {
	line, err := r.ReadBytes('\n')
	if err != nil {
		return nil, err
	}
	var fields map[string]jsontext.Value
	if err := json.Unmarshal(line, &fields); err != nil {
		return nil, err
	}
	for _, key := range required {
		field := fields[key]
		if len(field) == 0 || field.Kind() == 'n' {
			return nil, fmt.Errorf("missing or null %q", key)
		}
	}
	return fields, json.Unmarshal(line, value)
}

// Encode fixes the exact bytes of a format 2 log before its first publication.
func Encode(batch Batch) ([]byte, error) {
	if batch.Header.Version != Format || batch.Header.Count != len(batch.Changes) {
		return nil, errors.New("unsupported sync version or invalid change count")
	}
	var out bytes.Buffer
	if err := json.MarshalWrite(&out, batch.Header, json.Deterministic(true)); err != nil {
		return nil, err
	}
	out.WriteByte('\n')
	if out.Len() > maxBatchSize {
		return nil, errors.New("encoded batch exceeds size limit")
	}
	for _, change := range batch.Changes {
		if len(change.Value) == 0 {
			return nil, errors.New("change is missing its value")
		}
		if err := json.MarshalWrite(&out, change); err != nil {
			return nil, err
		}
		out.WriteByte('\n')
		if out.Len() > maxBatchSize {
			return nil, errors.New("encoded batch exceeds size limit")
		}
	}
	return out.Bytes(), nil
}
