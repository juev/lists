// Package syncwire handles the plaintext Lists log and snapshot payload.
package syncwire

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"unicode/utf8"

	"github.com/juev/lists/core/internal/registers"
)

const format = 2
const maxBatchSize = 64 << 20

type Header struct {
	Version uint32            `json:"v"`
	Device  string            `json:"device"`
	Seq     uint64            `json:"seq"`
	Count   int               `json:"count"`
	Covers  map[string]uint64 `json:"covers,omitempty"`
}

type Batch struct {
	Header  Header
	Changes []registers.Change
}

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
	// shortcut: bound the inflated data until batches can be decoded into the transaction without buffering.
	limited := &io.LimitedReader{R: input, N: maxBatchSize + 1}
	r := bufio.NewReader(limited)
	var b Batch
	if err := readLine(r, &b.Header, "v", "device", "seq", "count"); err != nil {
		return Batch{}, fmt.Errorf("sync header: %w", err)
	}
	if b.Header.Version < 1 || b.Header.Version > format || b.Header.Count < 0 {
		return Batch{}, errors.New("unsupported sync version or invalid change count")
	}
	for i := 0; i < b.Header.Count; i++ {
		var c registers.Change
		if err := readLine(r, &c, "k", "i", "f", "t"); err != nil {
			return Batch{}, fmt.Errorf("sync change %d: %w", i+1, err)
		}
		if len(c.Value) == 0 {
			return Batch{}, fmt.Errorf("sync change %d is missing its value", i+1)
		}
		b.Changes = append(b.Changes, c)
	}
	// Reading through EOF also verifies the gzip checksum before yielding any changes.
	if _, err := r.ReadByte(); err != io.EOF {
		if err == nil {
			err = errors.New("more changes than the header declared")
		}
		return Batch{}, err
	}
	if limited.N == 0 {
		return Batch{}, errors.New("decoded batch exceeds size limit")
	}
	return b, nil
}

func readLine(r *bufio.Reader, value any, required ...string) error {
	line, err := r.ReadBytes('\n')
	if err != nil {
		return err
	}
	if !utf8.Valid(line) {
		return errors.New("invalid UTF-8")
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(line, &fields); err != nil {
		return err
	}
	for _, key := range required {
		if field := fields[key]; field == nil || bytes.Equal(field, []byte("null")) {
			return fmt.Errorf("missing or null %q", key)
		}
	}
	return json.Unmarshal(line, value)
}

func Encode(b Batch) ([]byte, error) {
	if b.Header.Version < 1 || b.Header.Version > format || b.Header.Count != len(b.Changes) {
		return nil, errors.New("unsupported sync version or invalid change count")
	}
	var out bytes.Buffer
	enc := json.NewEncoder(&out)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(b.Header); err != nil {
		return nil, err
	}
	for _, c := range b.Changes {
		if len(c.Value) == 0 {
			return nil, errors.New("change is missing its value")
		}
		if err := enc.Encode(c); err != nil {
			return nil, err
		}
		if out.Len() > maxBatchSize {
			return nil, errors.New("encoded batch exceeds size limit")
		}
	}
	return out.Bytes(), nil
}
