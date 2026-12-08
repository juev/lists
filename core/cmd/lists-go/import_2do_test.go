package main

import (
	"archive/zip"
	"bytes"
	"database/sql"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCLI2DoImportMatchesRustWithAttachments(t *testing.T) {
	reader := os.Getenv("LISTS_RUST_READER")
	if reader == "" {
		t.Skip("set LISTS_RUST_READER to the Rust CLI")
	}
	dir := t.TempDir()
	file := filepath.Join(dir, "2do.db")
	uri := url.URL{Scheme: "file", Path: file}
	db, err := sql.Open("sqlite3", uri.String())
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.Exec(`CREATE TABLE calendars (uid TEXT,title TEXT,colorhex TEXT,isinboxcal INTEGER,isdeleted INTEGER,listtype INTEGER,smartsearch TEXT,displayorder INTEGER);
	CREATE TABLE tasks (primid INTEGER PRIMARY KEY,uid TEXT,calendaruid TEXT,title TEXT,notes TEXT,duedate DOUBLE,duetime DOUBLE,startdate DOUBLE,
		priority INTEGER,iscompleted INTEGER,completeddate DOUBLE,tags TEXT,parent TEXT,tasktype INTEGER,repeattype INTEGER,url TEXT,isdeleted INTEGER,displayorder INTEGER,
		repeatvalue INTEGER DEFAULT 0,recurrence INTEGER DEFAULT 1,recurrenceendtype INTEGER DEFAULT 0,recurrenceendrepeats INTEGER DEFAULT 0,recurrenceenddate DOUBLE DEFAULT 0);
	CREATE TABLE taskattachments (taskuid TEXT,displayname TEXT,fileextension TEXT,relativepath TEXT,isdeleted INTEGER,orderindex INTEGER);
	INSERT INTO calendars VALUES ('inbox','Inbox','#000000',1,0,6,'',0),('home','Дом','#379417',0,0,0,'',1),('smart','Smart','#000000',0,0,0,'type:overdue',2);
	INSERT INTO tasks VALUES (1,'parent','home','Fix it','',1790510400,930,1790467200,1,0,0,'home','',2,258,'https://example.org',0,1,2,1,0,0,0),
		(2,'child','home','Paint','',6406192800,999999,6406192800,9,1,1790596633,'','parent',0,0,'',0,2,0,1,0,0,0),
		(3,'inbox-task','inbox','Last Friday','',1790510400,999999,6406192800,5,0,0,'','',0,264,'',0,3,6,2,0,0,0),
		(4,'odd','home','Unknown repeat','',1790510400,999999,6406192800,11,0,0,'','',0,513,'',0,4,0,1,0,0,0);
	INSERT INTO taskattachments VALUES ('parent','Plan','jpg','aa/image.jpg',0,0),('parent','Unsafe','txt','../../2do.db',0,1);`)
	if err != nil {
		db.Close()
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	database, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	archive := filepath.Join(dir, "backup.2dodb")
	var buffer bytes.Buffer
	z := zip.NewWriter(&buffer)
	for name, data := range map[string][]byte{"2do.db": database, "2DoBackupPayload/Attachments/aa/image.jpg": []byte("jpeg bytes"), "../../outside.txt": []byte("not imported")} {
		w, err := z.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write(data); err != nil {
			t.Fatal(err)
		}
	}
	if err := z.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(archive, buffer.Bytes(), 0600); err != nil {
		t.Fatal(err)
	}
	candidate, legacy := checkFileImport(t, reader, "import-2do", archive, "2Do: 1 lists, 4 tasks, 1 attachments",
		`"Fix it","https://example.org","2026-09-27","2026-09-27T09:30"`, `"monthly",2,null,27`, `"monthly",1,null,null,-1,5`, `"2do-repeat"`)
	var outcome [2]string
	for i, dir := range []string{candidate, legacy} {
		db, err := openDatabase(dir, "ro")
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		var task, id, name, mime string
		var n int
		if err := db.QueryRow(`SELECT count(*),task_id,id,name,mime FROM attachments WHERE deleted=0`).Scan(&n, &task, &id, &name, &mime); err != nil {
			t.Fatal(err)
		}
		if n != 1 || name != "Plan.jpg" || mime != "image/jpeg" {
			t.Fatalf("bad attachments: %d %q %q", n, name, mime)
		}
		var out bytes.Buffer
		if err := run(t.Context(), &out, []string{dir, "file", task, id}); err != nil || out.String() != "jpeg bytes" {
			t.Fatalf("attachment bytes: %v %q", err, &out)
		}
		outcome[i] = id
	}
	if outcome[0] != outcome[1] {
		t.Fatalf("attachment IDs differ: %v", outcome)
	}
	db, err = openDatabase(candidate, "ro")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var digest string
	if err := db.QueryRow(`SELECT sha256 FROM attachments WHERE id=?`, outcome[0]).Scan(&digest); err != nil {
		t.Fatal(err)
	}
	registers := func() string {
		t.Helper()
		var snapshot string
		if err := db.QueryRow(`SELECT json_group_array(json_array(kind,id,field,value,stamp) ORDER BY kind,id,field) FROM fields`).Scan(&snapshot); err != nil {
			t.Fatal(err)
		}
		return snapshot
	}
	before := registers()
	blobs := filepath.Join(candidate, "blobs")
	if err := os.WriteFile(filepath.Join(blobs, digest), []byte("corrupt"), 0600); err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	if err := run(t.Context(), &out, []string{candidate, "import-2do", archive}); err == nil || !strings.Contains(err.Error(), "blob does not match its digest") {
		t.Fatalf("corrupt existing blob: %v %q", err, &out)
	}
	if got := registers(); got != before || out.Len() != 0 {
		t.Fatal("failed import changed registers or wrote a success report")
	}
	if entries, err := os.ReadDir(blobs); err != nil || len(entries) != 1 || entries[0].Name() != digest {
		t.Fatalf("blob directory after failed import: %v %v", entries, err)
	}
}
