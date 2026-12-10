package main

import (
	"database/sql"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func testWebSyncConfig(t *testing.T, env map[string]string) webSyncConfig {
	t.Helper()
	config, err := parseWebSyncConfig(func(name string) string { return env[name] })
	if err != nil {
		t.Fatal(err)
	}
	return config
}

func testWebSyncDB(t *testing.T) *sql.DB {
	t.Helper()
	db, err := openServerStore(t.Context(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	return db
}

func TestWebSyncConfigRejectsInvalidEnvWithoutEchoingIt(t *testing.T) {
	const secret = "hidden-config-secret"
	for _, env := range []map[string]string{
		{"LISTS_SYNC": secret},
		{"LISTS_SYNC": " webdav "},
		{"LISTS_SYNC": "folder"},
		{"LISTS_SYNC": "caldav"},
		{"LISTS_SYNC": "webdav", "LISTS_SYNC_URL": "https://user:" + secret + "@dav.example.test"},
		{"LISTS_SYNC": "caldav", "LISTS_SYNC_URL": "https://dav.example.test/?token=" + secret},
		{"LISTS_SYNC": "caldav", "LISTS_SYNC_URL": "https://dav.example.test/#" + secret},
		{"LISTS_SYNC": "webdav", "LISTS_SYNC_URL": "file://vault/" + secret},
	} {
		if _, err := parseWebSyncConfig(func(name string) string { return env[name] }); err == nil ||
			strings.Contains(err.Error(), secret) {
			t.Fatalf("want a config error without its value, got %v", err)
		}
	}
}

func TestWebSyncConfigMatchesConfiguredDAVWithoutRewritingIt(t *testing.T) {
	for _, kind := range []string{"webdav", "caldav"} {
		t.Run(kind, func(t *testing.T) {
			db := testWebSyncDB(t)
			const address = "https://dav.example.test/storage/"
			raw := `{"kind":"` + kind + `","url":"` + address + `","user":"Lists user"}`
			importSQL(t, db, `INSERT INTO meta(key,value) VALUES ('sync',?), ('sync_ok','last pass')`, raw)
			config := testWebSyncConfig(t, map[string]string{
				"LISTS_SYNC": kind, "LISTS_SYNC_URL": " " + strings.TrimSuffix(address, "/") + " ",
				"LISTS_SYNC_USER": "Lists user", "LISTS_SYNC_PASSWORD": " pass with spaces ",
			})
			if err := config.prepare(t.Context(), db); err != nil {
				t.Fatal(err)
			}
			if config.password != " pass with spaces " {
				t.Fatal("changed the runtime password")
			}
			for _, env := range []map[string]string{
				{"LISTS_SYNC": "folder", "LISTS_SYNC_PATH": t.TempDir()},
				{"LISTS_SYNC": kind, "LISTS_SYNC_URL": address, "LISTS_SYNC_USER": "different-user"},
				{"LISTS_SYNC": kind, "LISTS_SYNC_URL": address},
				{"LISTS_SYNC": kind, "LISTS_SYNC_URL": "http://dav.example.test/storage/", "LISTS_SYNC_USER": "Lists user"},
				{"LISTS_SYNC": kind, "LISTS_SYNC_URL": "https://other.example.test/storage/", "LISTS_SYNC_USER": "Lists user"},
				{"LISTS_SYNC": kind, "LISTS_SYNC_URL": "https://dav.example.test/different-storage/", "LISTS_SYNC_USER": "Lists user"},
			} {
				if err := testWebSyncConfig(t, env).prepare(t.Context(), db); err == nil {
					t.Error("accepted a different sync target")
				}
			}
			if got := syncMergeText(t, db, `SELECT value FROM meta WHERE key='sync'`); got != raw {
				t.Fatal("changed the Rust configuration")
			}
			if got := syncMergeText(t, db, `SELECT value FROM meta WHERE key='sync_ok'`); got != "last pass" {
				t.Fatal("changed the Rust checkpoint")
			}
		})
	}
}

func TestWebSyncConfigFolderChecksDirectoryIdentityAndPreservesSealedState(t *testing.T) {
	db := testWebSyncDB(t)
	vault := t.TempDir()
	link := filepath.Join(t.TempDir(), "alias")
	if err := os.Symlink(vault, link); err != nil {
		t.Fatal(err)
	}
	importSQL(t, db, `INSERT INTO meta(key,value) VALUES ('sync',json_object('kind','folder','path',?))`, vault)
	importSQL(t, db, `INSERT INTO meta(key,value) VALUES ('sealed_vault','rust-vault')`)

	for _, passphrase := range []string{"", " pass phrase "} {
		config := testWebSyncConfig(t, map[string]string{
			"LISTS_SYNC": "folder", "LISTS_SYNC_PATH": link, "LISTS_SYNC_PASSPHRASE": passphrase,
		})
		if err := config.prepare(t.Context(), db); err != nil || config.passphrase != passphrase {
			t.Fatalf("same directory was not recognized or runtime passphrase was changed: %v", err)
		}
	}
	if err := testWebSyncConfig(t, map[string]string{
		"LISTS_SYNC": "folder", "LISTS_SYNC_PATH": t.TempDir(),
	}).prepare(t.Context(), db); err == nil {
		t.Fatal("accepted a different directory")
	}
	if got := syncMergeText(t, db, `SELECT value FROM meta WHERE key='sealed_vault'`); got != "rust-vault" {
		t.Fatal("changed the sealed vault marker")
	}
}

func TestWebSyncConfigOffPreservesStoredConfiguration(t *testing.T) {
	db := testWebSyncDB(t)
	// Malformed values must not silently become an unconfigured store.
	const malformed = `{"kind":"caldav","url":"https://dav.example.test/","user":null}`
	importSQL(t, db, `INSERT INTO meta(key,value) VALUES ('sync',?), ('own_seq','7'), ('force_snapshot','1')`, malformed)
	if err := testWebSyncConfig(t, map[string]string{
		"LISTS_SYNC": "caldav", "LISTS_SYNC_URL": "https://dav.example.test",
	}).prepare(t.Context(), db); err == nil {
		t.Fatal("accepted malformed stored config")
	}
	for _, kind := range []string{"", "off"} {
		config := testWebSyncConfig(t, map[string]string{
			"LISTS_SYNC": kind, "LISTS_SYNC_URL": "ignored", "LISTS_SYNC_PASSWORD": "ignored",
		})
		if err := config.prepare(t.Context(), db); err != nil || config.Kind != kind || config.URL != "" || config.password != "" {
			t.Fatalf("kind %q did not disable sync: %v", kind, err)
		}
	}
	for key, want := range map[string]string{"sync": malformed, "own_seq": "7", "force_snapshot": "1"} {
		if got := syncMergeText(t, db, `SELECT value FROM meta WHERE key=?`, key); got != want {
			t.Errorf("%s changed when disabling sync", key)
		}
	}
}

func TestWebSyncConfigInitializesCalDAVAndStoresNoSecrets(t *testing.T) {
	db := testWebSyncDB(t)
	env := map[string]string{
		"LISTS_SYNC":            "caldav",
		"LISTS_SYNC_URL":        "https://dav.example.test",
		"LISTS_SYNC_PASSWORD":   "hidden-password",
		"LISTS_SYNC_PASSPHRASE": "hidden-passphrase",
	}
	for range 2 {
		config := testWebSyncConfig(t, env)
		if err := config.prepare(t.Context(), db); err != nil || config.Kind != "caldav" || config.password != env["LISTS_SYNC_PASSWORD"] {
			t.Fatalf("CalDAV config did not initialize idempotently: %v", err)
		}
	}
	if got := syncMergeText(t, db, `SELECT json_extract(value,'$.kind') || ' ' || json_extract(value,'$.url') || ' ' ||
			json_type(value,'$.user') FROM meta WHERE key='sync'`); got != "caldav https://dav.example.test text" {
		t.Fatal("did not write Rust-compatible CalDAV metadata")
	}
	if got := syncMergeText(t, db, `SELECT count(*) FROM meta WHERE value LIKE '%hidden-%'`); got != "0" {
		t.Fatal("persisted a runtime credential")
	}
}

func TestWebSyncConfigKeepsFileJoinIntentAcrossRestart(t *testing.T) {
	for _, config := range []map[string]string{
		{"LISTS_SYNC": "folder", "LISTS_SYNC_PATH": t.TempDir()},
		{"LISTS_SYNC": "webdav", "LISTS_SYNC_URL": "https://dav.example.test/store"},
	} {
		t.Run(config["LISTS_SYNC"], func(t *testing.T) {
			db := testWebSyncDB(t)
			config["LISTS_SYNC_PASSWORD"] = "hidden-password"
			config["LISTS_SYNC_PASSPHRASE"] = "hidden-passphrase"
			cfg := testWebSyncConfig(t, config)
			if err := cfg.prepare(t.Context(), db); err != nil {
				t.Fatal(err)
			}
			intent := syncMergeText(t, db, `SELECT value FROM meta WHERE key='go_file_join'`)
			if intent == "" {
				t.Fatal("initial sync did not record an intent")
			}
			if err := cfg.prepare(t.Context(), db); err != nil {
				t.Fatal(err)
			}
			if got := syncMergeText(t, db, `SELECT value FROM meta WHERE key='go_file_join'`); got != intent {
				t.Fatal("restart changed the initial vault ID")
			}
			if got := syncMergeText(t, db, `SELECT count(*) FROM meta WHERE value LIKE '%hidden-%'`); got != "0" {
				t.Fatal("persisted a runtime credential")
			}
		})
	}
}

func TestWebSyncConfigCannotInitializeCalDAVWithUnboundCheckpoint(t *testing.T) {
	db := testWebSyncDB(t)
	importSQL(t, db, `INSERT INTO meta(key,value) VALUES ('caldav_home','/old-home/')`)
	env := map[string]string{"LISTS_SYNC": "caldav", "LISTS_SYNC_URL": "https://dav.example.test"}
	if err := testWebSyncConfig(t, env).prepare(t.Context(), db); err == nil {
		t.Fatal("new configuration reused an unbound CalDAV checkpoint")
	}
	if got := syncMergeText(t, db, `SELECT value FROM meta WHERE key='caldav_home'`); got != "/old-home/" {
		t.Fatal("changed existing checkpoint")
	}
	if got := syncMergeText(t, db, `SELECT count(*) FROM meta WHERE key='sync'`); got != "0" {
		t.Fatal("wrote config despite an unbound checkpoint")
	}
}
