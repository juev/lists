package registers

import (
	"context"
	"database/sql"
	"testing"

	_ "github.com/ncruces/go-sqlite3/driver"
)

func TestLatestRegisterWinsWithoutDirtyingRemoteWrites(t *testing.T) {
	ctx := context.Background()
	db, err := sql.Open("sqlite3", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`CREATE TABLE fields (
		kind TEXT NOT NULL, id TEXT NOT NULL, field TEXT NOT NULL, value TEXT NOT NULL,
		stamp TEXT NOT NULL, dirty INTEGER NOT NULL DEFAULT 0,
		PRIMARY KEY (kind,id,field)) WITHOUT ROWID`); err != nil {
		t.Fatal(err)
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	for _, c := range []struct {
		stamp, value   string
		local, changed bool
	}{
		{"000000000001-0000-bbbbbbbbbbbb", `"first"`, true, true},
		{"000000000001-0000-aaaaaaaaaaaa", `"older"`, false, false},
		{"000000000001-0000-bbbbbbbbbbbb", `"duplicate"`, false, false},
		{"000000000001-0001-aaaaaaaaaaaa", `null`, false, true},
	} {
		if got, err := Apply(ctx, tx, Change{Kind: "task", ID: "id", Field: "title", Value: []byte(c.value), Stamp: c.stamp}, c.local); got != c.changed || err != nil {
			t.Fatalf("apply %q = %v, %v; want %v", c.stamp, got, err, c.changed)
		}
	}
	if _, err := Apply(ctx, tx, Change{Kind: "task", ID: "id", Field: "title", Value: []byte(`"bad"`), Stamp: "not canonical"}, true); err == nil {
		t.Fatal("accepted invalid stamp")
	}
	var value, stamp string
	var dirty int
	if err := tx.QueryRow(`SELECT value,stamp,dirty FROM fields WHERE kind='task' AND id='id' AND field='title'`).Scan(&value, &stamp, &dirty); err != nil || value != "null" || stamp != "000000000001-0001-aaaaaaaaaaaa" || dirty != 0 {
		t.Fatalf("register = (%q,%q,%d), %v", value, stamp, dirty, err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
}
