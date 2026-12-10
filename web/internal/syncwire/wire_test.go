package syncwire

import (
	"bytes"
	"compress/gzip"
	"strings"
	"testing"
)

const logBatch = `{"v":2,"device":"aaaaaaaaaaaa","seq":7,"count":1}
{"k":"task","i":"x","f":"title","v":"Квартальный отчёт","t":"000000000001-0000-aaaaaaaaaaaa"}
`

func TestLogRoundTrip(t *testing.T) {
	batch, err := Decode([]byte(logBatch))
	if err != nil {
		t.Fatal(err)
	}
	if batch.Header.Device != "aaaaaaaaaaaa" || batch.Header.Seq != 7 || len(batch.Changes) != 1 || batch.Changes[0].Field != "title" {
		t.Fatalf("decoded wrong batch: %+v", batch)
	}
	encoded, err := Encode(batch)
	if err != nil || string(encoded) != logBatch {
		t.Fatalf("encoded %s: %v", encoded, err)
	}
}

func TestLegacyCompressedSnapshot(t *testing.T) {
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
	batch, err := Decode(zipped.Bytes())
	if err != nil || batch.Header.Version != 1 || batch.Header.Covers["bbbbbbbbbbbb"] != 5 {
		t.Fatalf("snapshot = %+v, %v", batch, err)
	}
	bad := bytes.Clone(zipped.Bytes())
	bad[len(bad)-8] ^= 1
	for _, truncated := range [][]byte{bad, zipped.Bytes()[:zipped.Len()-1]} {
		if batch, err := Decode(truncated); err == nil || len(batch.Changes) != 0 {
			t.Fatalf("accepted gzip with a damaged trailer: %+v", batch)
		}
	}
}

func TestRefusesIncompleteOrAmbiguousBatch(t *testing.T) {
	for name, input := range map[string]string{
		"missing final LF":       logBatch[:len(logBatch)-1],
		"count too high":         strings.ReplaceAll(logBatch, `"count":1`, `"count":2`),
		"unsupported version":    strings.ReplaceAll(logBatch, `"v":2`, `"v":3`),
		"missing value":          strings.ReplaceAll(logBatch, `"v":"Квартальный отчёт",`, ""),
		"case variant":           strings.ReplaceAll(logBatch, `"device"`, `"Device"`),
		"duplicate field":        strings.ReplaceAll(logBatch, `"f":"title"`, `"f":"title","f":"notes"`),
		"invalid Unicode escape": strings.ReplaceAll(logBatch, `"Квартальный отчёт"`, `"\uD800"`),
		"null coverage cursor":   strings.ReplaceAll(logBatch, `"count":1}`, `"count":1,"covers":{"bbbbbbbbbbbb":null}}`),
		"non-UTF-8":              logBatch + "\xff\n",
	} {
		t.Run(name, func(t *testing.T) {
			if batch, err := Decode([]byte(input)); err == nil || len(batch.Changes) != 0 {
				t.Fatalf("accepted invalid batch: %+v", batch)
			}
		})
	}
	batch, err := Decode(bytes.ReplaceAll([]byte(logBatch), []byte(`"Квартальный отчёт"`), []byte("null")))
	if err != nil || len(batch.Changes) != 1 || string(batch.Changes[0].Value) != "null" {
		t.Fatalf("explicit null register = %+v, %v", batch, err)
	}
}
