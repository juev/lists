package main

import (
	"bufio"
	"context"
	"encoding/json"
	"net/http"
	"os"
	"os/exec"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/juev/lists/web/internal/store"
)

func TestAllTasksMatchRustJSON(t *testing.T) {
	db, cli, dir, id := taskStore(t)
	const note = "Заметка 🌿\nSecond line"
	if out, err := exec.CommandContext(t.Context(), cli, dir, "note", id, note).CombinedOutput(); err != nil {
		t.Fatalf("seed task note: %v: %s", err, out)
	}
	const tag = "лес"
	if out, err := exec.CommandContext(t.Context(), cli, dir, "add", "Tagged #"+tag).CombinedOutput(); err != nil {
		t.Fatalf("seed tagged task: %v: %s", err, out)
	}

	ctx, base := rustTaskServer(t, dir)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/api/tasks?scope=all", nil)
	if err != nil {
		t.Fatal(err)
	}
	client := &http.Client{Transport: &http.Transport{}}
	defer client.CloseIdleConnections()
	res, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("Rust /api/tasks?scope=all: %s", res.Status)
	}
	var want []map[string]any
	decoder := json.NewDecoder(res.Body)
	decoder.UseNumber()
	if err := decoder.Decode(&want); err != nil {
		t.Fatal(err)
	}
	if len(want) != 3 || want[0]["title"] != "Keep this task" || want[1]["id"] != id || want[1]["notes"] != note ||
		!reflect.DeepEqual(want[2]["tags"], []any{tag}) {
		t.Fatalf("Rust fixture is missing the intended rows: %#v", want)
	}

	tasks, err := store.AllTasks(ctx, db, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	var encoded strings.Builder
	if err := json.NewEncoder(&encoded).Encode(tasks); err != nil {
		t.Fatal(err)
	}
	var got []map[string]any
	decoder = json.NewDecoder(strings.NewReader(encoded.String()))
	decoder.UseNumber()
	if err := decoder.Decode(&got); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("Go rows do not match the Rust API\nGot:  %#v\nWant: %#v", got, want)
	}
}

func rustTaskServer(t *testing.T, dir string) (context.Context, string) {
	t.Helper()
	web := os.Getenv("LISTS_RUST_WEB")
	if web == "" {
		t.Skip("set LISTS_RUST_WEB to the baseline lists-web executable")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	t.Cleanup(cancel)
	cmd := exec.CommandContext(ctx, web)
	cmd.Env = []string{"LISTS_WEB_LISTEN=127.0.0.1:0", "LISTS_WEB_DATA=" + dir, "LISTS_SYNC=off"}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { cancel(); _ = cmd.Wait() })
	scanner := bufio.NewScanner(stdout)
	if !scanner.Scan() {
		t.Fatalf("Rust server did not announce its address: %v", scanner.Err())
	}
	addr, ok := strings.CutPrefix(scanner.Text(), "lists-web: http://127.0.0.1:")
	if !ok {
		t.Fatalf("unexpected Rust listener: %q", scanner.Text())
	}
	return ctx, "http://127.0.0.1:" + addr
}
