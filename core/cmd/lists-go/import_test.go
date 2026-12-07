package main

import (
	"bytes"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestCLIImportsListsJSONLikeRust(t *testing.T) {
	reader, demo := os.Getenv("LISTS_RUST_READER"), os.Getenv("LISTS_RUST_DEMO")
	if reader == "" || demo == "" {
		t.Skip("set LISTS_RUST_READER and LISTS_RUST_DEMO to the compiled Rust examples")
	}
	source, legacy, candidate, scratch := t.TempDir(), t.TempDir(), t.TempDir(), t.TempDir()
	cmd := exec.Command(demo, source)
	cmd.Env = append(cmd.Environ(), "TMPDIR="+t.TempDir())
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("Rust demo: %v\n%s", err, out)
	}
	rust := func(dir string, args ...string) string {
		t.Helper()
		out, err := exec.Command(reader, append([]string{dir}, args...)...).CombinedOutput()
		if err != nil {
			t.Fatalf("Rust %s: %v\n%s", args[0], err, out)
		}
		return string(out)
	}
	src := filepath.Join(scratch, "source.json")
	rust(source, "export-json", src)
	rust(candidate, "list") // Existing v2 database, otherwise Go deliberately refuses to write.
	db, err := openDatabase(candidate, "rw")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`CREATE TRIGGER refuse_import BEFORE INSERT ON tasks BEGIN SELECT RAISE(ABORT,'task projection refused'); END`); err != nil {
		t.Fatal(err)
	}
	if err := run(t.Context(), io.Discard, []string{candidate, "import-json", src}); err == nil || !strings.Contains(err.Error(), "task projection refused") {
		t.Fatalf("projection failure did not abort import: %v", err)
	}
	var count int
	if err := db.QueryRow(`SELECT count(*) FROM fields WHERE kind='list' AND id<>'inbox'`).Scan(&count); err != nil || count != 0 {
		t.Fatalf("failed import left list registers: %d, %v", count, err)
	}
	if _, err := db.Exec(`DROP TRIGGER refuse_import`); err != nil {
		t.Fatal(err)
	}
	invalid := filepath.Join(scratch, "unsupported.json")
	if err := os.WriteFile(invalid, []byte(`{"format":"lists","version":2,"tasks":[{"id":"1","title":"do not import"}]}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := run(t.Context(), io.Discard, []string{candidate, "import-json", invalid}); err == nil || !strings.Contains(err.Error(), "unsupported Lists export version") {
		t.Fatalf("newer export version accepted: %v", err)
	}
	if got := rust(candidate, "list"); got != "" {
		t.Fatalf("refused archive changed tasks: %q", got)
	}
	legacyReport := rust(legacy, "import", src)
	var goReport bytes.Buffer
	apply := func() {
		t.Helper()
		goReport.Reset()
		if err := run(t.Context(), &goReport, []string{candidate, "import-json", src}); err != nil {
			t.Fatal(err)
		}
		if goReport.String() != legacyReport || !strings.Contains(legacyReport, "attachment was not imported") {
			t.Fatalf("import reports differ:\nGo:   %s\nRust: %s", &goReport, legacyReport)
		}
	}
	projection := func(dir string) map[string]any {
		t.Helper()
		var out bytes.Buffer
		if err := run(t.Context(), &out, []string{dir, "export-json"}); err != nil {
			t.Fatal(err)
		}
		var result map[string]any
		if err := json.Unmarshal(out.Bytes(), &result); err != nil {
			t.Fatal(err)
		}
		delete(result, "exported")
		return result
	}
	apply()
	want, got := projection(legacy), projection(candidate)
	if len(want["tasks"].([]any)) <= 1 || len(want["filters"].([]any)) == 0 {
		t.Fatal("reference import lacks tasks and saved filters")
	}
	for field, expected := range want {
		if !reflect.DeepEqual(got[field], expected) {
			t.Fatalf("Go import differs at %s\ngot: %v\nwant: %v", field, got[field], expected)
		}
	}
	apply()
	if repeated := projection(candidate); !reflect.DeepEqual(got, repeated) {
		t.Fatal("re-import duplicated or changed the projection")
	}
	if w, g := rust(legacy, "list"), rust(candidate, "list"); g == "" || w != g {
		t.Fatalf("independent Rust readback differs:\n%s\n%s", w, g)
	}
}
