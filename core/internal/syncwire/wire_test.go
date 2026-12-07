package syncwire

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"testing"
)

const logBatch = `{"v":2,"device":"aaaaaaaaaaaa","seq":7,"count":1}
{"k":"task","i":"x","f":"title","v":"Квартальный отчёт","t":"000000000001-0000-aaaaaaaaaaaa"}
`

func TestRustBatchRoundTrip(t *testing.T) {
	b, err := Decode([]byte(logBatch))
	if err != nil {
		t.Fatal(err)
	}
	if b.Header.Device != "aaaaaaaaaaaa" || b.Header.Seq != 7 || len(b.Changes) != 1 || b.Changes[0].Field != "title" {
		t.Fatalf("decoded wrong batch: %+v", b)
	}
	encoded, err := Encode(b)
	if err != nil || string(encoded) != logBatch {
		t.Fatalf("encoded %s: %v", encoded, err)
	}
}

func TestReadsCompressedFormatOneSnapshot(t *testing.T) {
	input := bytes.Replace([]byte(logBatch), []byte(`"v":2`), []byte(`"v":1`), 1)
	input = bytes.Replace(input, []byte(`"count":1}`), []byte(`"count":1,"covers":{"bbbbbbbbbbbb":5}}`), 1)
	var zipped bytes.Buffer
	w := gzip.NewWriter(&zipped)
	if _, err := w.Write(input); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	b, err := Decode(zipped.Bytes())
	if err != nil || b.Header.Version != 1 || b.Header.Covers["bbbbbbbbbbbb"] != 5 {
		t.Fatalf("snapshot = %+v, %v", b, err)
	}
	if _, err := Decode(zipped.Bytes()[:zipped.Len()-1]); err == nil {
		t.Fatal("accepted gzip with a truncated trailer")
	}
}

func TestRejectsUnfinishedOrNewerBatch(t *testing.T) {
	for name, input := range map[string][]byte{
		"missing final LF":    []byte(logBatch[:len(logBatch)-1]),
		"count too high":      bytes.ReplaceAll([]byte(logBatch), []byte(`"count":1`), []byte(`"count":2`)),
		"unsupported version": bytes.ReplaceAll([]byte(logBatch), []byte(`"v":2`), []byte(`"v":3`)),
		"bad JSON":            bytes.ReplaceAll([]byte(logBatch), []byte(`"x"`), []byte(`x`)),
		"missing value":       bytes.ReplaceAll([]byte(logBatch), []byte(`"v":"Квартальный отчёт",`), nil),
		"non-UTF-8":           append([]byte(logBatch), 0xff, '\n'),
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := Decode(input); err == nil {
				t.Fatal("accepted invalid batch")
			}
		})
	}
	b, err := Decode(bytes.ReplaceAll([]byte(logBatch), []byte(`"Квартальный отчёт"`), []byte("null")))
	if err != nil || string(b.Changes[0].Value) != string(json.RawMessage("null")) {
		t.Fatalf("explicit null register = %+v, %v", b, err)
	}
}
