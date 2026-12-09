package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	sqldriver "database/sql/driver"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	sqlite3 "github.com/ncruces/go-sqlite3"
	ncsql "github.com/ncruces/go-sqlite3/driver"
)

// The tests below need to see the context database/sql hands to BeginTx and to
// trigger a cancellation inside the writer transaction. Both are done with a
// test-only driver wrapper and test-only SQLite functions; production code is
// untouched.

// cancelHook is the request cancellation the SQL function fires while the
// upload's transaction is open.
var cancelHook atomic.Pointer[context.CancelFunc]

// abortCommit makes the connection's commit hook refuse the next COMMIT, so the
// failed-commit path can be exercised with real driver semantics.
var abortCommit atomic.Bool

var txDriverSeq atomic.Int64

// txCtxRecorder keeps the context database/sql passed to BeginTx.
type txCtxRecorder struct {
	mu  sync.Mutex
	ctx context.Context
	ok  bool
}

func (r *txCtxRecorder) record(ctx context.Context) {
	r.mu.Lock()
	r.ctx, r.ok = ctx, true
	r.mu.Unlock()
}

func (r *txCtxRecorder) reset() {
	r.mu.Lock()
	r.ctx, r.ok = nil, false
	r.mu.Unlock()
}

func (r *txCtxRecorder) last() (context.Context, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.ctx, r.ok
}

type txRecDriver struct {
	inner *ncsql.SQLite
	rec   *txCtxRecorder
	setup func(*sqlite3.Conn) error
}

func (d *txRecDriver) Open(name string) (sqldriver.Conn, error) {
	c, err := d.inner.Open(name)
	if err != nil {
		return nil, err
	}
	return d.wrap(c), nil
}

func (d *txRecDriver) OpenConnector(name string) (sqldriver.Connector, error) {
	c, err := d.inner.OpenConnector(name)
	if err != nil {
		return nil, err
	}
	return &txRecConnector{inner: c, d: d}, nil
}

func (d *txRecDriver) wrap(c sqldriver.Conn) sqldriver.Conn {
	if d.setup != nil {
		if raw, ok := c.(interface{ Raw() *sqlite3.Conn }); ok {
			if err := d.setup(raw.Raw()); err != nil {
				panic(err)
			}
		}
	}
	return &txRecConn{Conn: c, d: d}
}

type txRecConnector struct {
	inner sqldriver.Connector
	d     *txRecDriver
}

func (c *txRecConnector) Connect(ctx context.Context) (sqldriver.Conn, error) {
	conn, err := c.inner.Connect(ctx)
	if err != nil {
		return nil, err
	}
	return c.d.wrap(conn), nil
}

func (c *txRecConnector) Driver() sqldriver.Driver { return c.d }

type txRecConn struct {
	sqldriver.Conn
	d *txRecDriver
}

func (c *txRecConn) BeginTx(ctx context.Context, opts sqldriver.TxOptions) (sqldriver.Tx, error) {
	c.d.rec.record(ctx)
	tx, err := c.Conn.(sqldriver.ConnBeginTx).BeginTx(ctx, opts)
	if err != nil {
		return nil, err
	}
	if hook := afterCommitHook.Load(); hook != nil {
		return &observedTx{Tx: tx, after: hook}, nil
	}
	return tx, nil
}

func (c *txRecConn) ExecContext(ctx context.Context, query string, args []sqldriver.NamedValue) (sqldriver.Result, error) {
	if e, ok := c.Conn.(sqldriver.ExecerContext); ok {
		return e.ExecContext(ctx, query, args)
	}
	return nil, sqldriver.ErrSkip
}

func (c *txRecConn) PrepareContext(ctx context.Context, query string) (sqldriver.Stmt, error) {
	if e, ok := c.Conn.(sqldriver.ConnPrepareContext); ok {
		return e.PrepareContext(ctx, query)
	}
	return c.Conn.Prepare(query)
}

func (c *txRecConn) ResetSession(ctx context.Context) error {
	if e, ok := c.Conn.(sqldriver.SessionResetter); ok {
		return e.ResetSession(ctx)
	}
	return nil
}

func (c *txRecConn) IsValid() bool {
	if e, ok := c.Conn.(sqldriver.Validator); ok {
		return e.IsValid()
	}
	return true
}

func (c *txRecConn) CheckNamedValue(nv *sqldriver.NamedValue) error {
	if e, ok := c.Conn.(sqldriver.NamedValueChecker); ok {
		return e.CheckNamedValue(nv)
	}
	return sqldriver.ErrSkip
}

// openRecordingStore opens the store through the test driver, which records the
// BeginTx context and runs setup on every new SQLite connection.
func openRecordingStore(t *testing.T, dir string, setup func(*sqlite3.Conn) error) (*sql.DB, *txCtxRecorder) {
	t.Helper()
	rec := &txCtxRecorder{}
	name := fmt.Sprintf("sqlite3-ctxrec-%d", txDriverSeq.Add(1))
	sql.Register(name, &txRecDriver{inner: &ncsql.SQLite{}, rec: rec, setup: setup})
	path := filepath.Join(dir, "lists.sqlite")
	params := url.Values{"mode": {"rw"}, "_txlock": {"immediate"}, "_pragma": {"busy_timeout(5000)", "synchronous(NORMAL)"}}
	u := url.URL{Scheme: "file", Path: path, RawQuery: params.Encode()}
	db, err := sql.Open(name, u.String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	return db, rec
}

func cancelOnAttachment(t *testing.T, db *sql.DB, task string) {
	t.Helper()
	encoded, err := json.Marshal(task)
	if err != nil {
		t.Fatal(err)
	}
	trigger := `CREATE TRIGGER cancel_probe BEFORE INSERT ON fields
		WHEN NEW.kind='attachment' AND NEW.field='task' AND NEW.value='` + string(encoded) + `'
		BEGIN SELECT lists_cancel_probe(); END`
	if _, err := db.ExecContext(context.Background(), trigger); err != nil {
		t.Fatal(err)
	}
}

// TestCancelledUploadOwnsTransactionLifetime cancels the request from inside the
// upload's writer transaction. The transaction must belong to the upload, not to
// the request: if it were begun with the request context, database/sql would
// roll it back (and release the SQLite writer lock) the moment the request is
// cancelled, before the upload has cleaned up the blob it published.
func TestCancelledUploadOwnsTransactionLifetime(t *testing.T) {
	_, cli, dir, _ := taskStore(t)
	temp := t.TempDir()
	t.Setenv("TMPDIR", temp)
	task := seedUploadTask(t, cli, dir, "cancel ownership target")

	db, rec := openRecordingStore(t, dir, func(c *sqlite3.Conn) error {
		return c.CreateFunction("lists_cancel_probe", 0, sqlite3.INNOCUOUS, func(_ sqlite3.Context, _ ...sqlite3.Value) {
			if f := cancelHook.Load(); f != nil {
				(*f)()
			}
			time.Sleep(time.Millisecond)
		})
	})
	cancelOnAttachment(t, db, task)
	web := webRoutes("test", db, dir, "fixture-only", false, fixtureLimits())
	cookie := loginUploadWeb(t, web)

	const rounds = 20
	var cancelled int
	for round := 0; round < rounds; round++ {
		rec.reset()
		ctx, cancel := context.WithCancel(context.Background())
		cancelHook.Store(&cancel)
		body := []byte(uploadPDF + "ownership round")
		r := httptest.NewRequest("POST", "/api/upload?task="+url.QueryEscape(task)+"&name=example.pdf", bytes.NewReader(body))
		r = r.WithContext(ctx)
		r.ContentLength = int64(len(body))
		r.AddCookie(cookie)
		r.Header.Set("X-Lists", "1")
		w := httptest.NewRecorder()
		web.ServeHTTP(w, r)
		cancelHook.Store(nil)
		cancel()

		txCtx, seen := rec.last()
		if !seen {
			t.Fatalf("round %d: BeginTx never reached the driver", round)
		}
		if err := txCtx.Err(); err != nil {
			t.Fatalf("round %d: request cancellation reached the store transaction: %v", round, err)
		}
		if w.Code != http.StatusOK {
			cancelled++
		}
		if n := attachmentRows(t, context.Background(), db, task); n != 0 {
			t.Fatalf("round %d: cancelled upload committed %d rows", round, n)
		}
	}
	if cancelled == 0 {
		t.Fatal("no cancellation rounds observed")
	}
	var integrity string
	if err := db.QueryRowContext(context.Background(), `PRAGMA integrity_check`).Scan(&integrity); err != nil {
		t.Fatal(err)
	}
	if integrity != "ok" {
		t.Fatalf("SQLite integrity = %q", integrity)
	}
}

// TestCancelledUploadKeepsConcurrentWriterBlob races a cancelled upload against
// a successful Go upload of the same bytes. The cancelled writer must not remove
// the blob the successful writer keeps; this is the user-visible consequence of
// the ownership contract above.
func TestCancelledUploadKeepsConcurrentWriterBlob(t *testing.T) {
	_, cli, dir, _ := taskStore(t)
	temp := t.TempDir()
	t.Setenv("TMPDIR", temp)
	failing := seedUploadTask(t, cli, dir, "cancel racing target")
	keeping := seedUploadTask(t, cli, dir, "cancel keeping target")

	db, _ := openRecordingStore(t, dir, func(c *sqlite3.Conn) error {
		return c.CreateFunction("lists_cancel_probe", 0, sqlite3.INNOCUOUS, func(_ sqlite3.Context, _ ...sqlite3.Value) {
			if f := cancelHook.Load(); f != nil {
				(*f)()
			}
			time.Sleep(time.Millisecond)
		})
	})
	cancelOnAttachment(t, db, failing)
	web := webRoutes("test", db, dir, "fixture-only", false, fixtureLimits())
	cookie := loginUploadWeb(t, web)

	upload := func(ctx context.Context, task string, body []byte) *httptest.ResponseRecorder {
		r := httptest.NewRequest("POST", "/api/upload?task="+url.QueryEscape(task)+"&name=example.pdf", bytes.NewReader(body))
		r = r.WithContext(ctx)
		r.ContentLength = int64(len(body))
		r.AddCookie(cookie)
		r.Header.Set("X-Lists", "1")
		w := httptest.NewRecorder()
		web.ServeHTTP(w, r)
		return w
	}

	const rounds = 12
	var keptCount int
	for round := 0; round < rounds; round++ {
		body := []byte(uploadPDF + "cancel race " + fmt.Sprint(round))
		sum := sha256.Sum256(body)
		blob := filepath.Join(dir, "blobs", hex.EncodeToString(sum[:]))

		ctx, cancel := context.WithCancel(context.Background())
		cancelHook.Store(&cancel)
		var wg sync.WaitGroup
		var failed, kept *httptest.ResponseRecorder
		wg.Add(2)
		go func() {
			defer wg.Done()
			failed = upload(ctx, failing, body)
		}()
		go func() {
			defer wg.Done()
			kept = upload(context.Background(), keeping, body)
		}()
		wg.Wait()
		cancelHook.Store(nil)
		cancel()

		if kept.Code != http.StatusOK {
			t.Fatalf("round %d: kept upload status = %d %s", round, kept.Code, kept.Body.String())
		}
		keptCount++
		if failed.Code == http.StatusOK {
			t.Fatalf("round %d: the cancelled upload committed", round)
		}
		if n := attachmentRows(t, context.Background(), db, failing); n != 0 {
			t.Fatalf("round %d: cancelled upload committed %d rows", round, n)
		}
		if n := attachmentRows(t, context.Background(), db, keeping); n != keptCount {
			t.Fatalf("round %d: keeping rows = %d, want %d", round, n, keptCount)
		}
		data, err := os.ReadFile(blob)
		if err != nil || !bytes.Equal(data, body) {
			t.Fatalf("round %d: cancelled upload discarded a blob the successful writer kept: %v", round, err)
		}
	}
	for _, name := range blobFiles(t, dir) {
		if len(name) > 0 && name[0] == '.' {
			t.Fatalf("staged blob left behind: %s", name)
		}
	}
	if leftovers := uploadTempDirs(t, temp); len(leftovers) != 0 {
		t.Fatalf("cancelled uploads left temp dirs: %v", leftovers)
	}
}

// TestFailedCommitKeepsPublishedBlob checks the failed-commit path against real
// driver semantics: a commit hook refuses COMMIT, SQLite rolls the transaction
// back, and the upload must keep the bytes it published rather than delete a
// blob the store may or may not have kept.
func TestFailedCommitKeepsPublishedBlob(t *testing.T) {
	_, cli, dir, _ := taskStore(t)
	temp := t.TempDir()
	t.Setenv("TMPDIR", temp)
	task := seedUploadTask(t, cli, dir, "failed commit target")

	db, _ := openRecordingStore(t, dir, func(c *sqlite3.Conn) error {
		c.CommitHook(func() bool { return !abortCommit.Load() })
		return nil
	})
	web := webRoutes("test", db, dir, "fixture-only", false, fixtureLimits())
	cookie := loginUploadWeb(t, web)

	body := []byte(uploadPDF + "failed commit")
	sum := sha256.Sum256(body)
	blob := filepath.Join(dir, "blobs", hex.EncodeToString(sum[:]))

	abortCommit.Store(true)
	r := httptest.NewRequest("POST", "/api/upload?task="+url.QueryEscape(task)+"&name=example.pdf", bytes.NewReader(body))
	r.ContentLength = int64(len(body))
	r.AddCookie(cookie)
	r.Header.Set("X-Lists", "1")
	w := httptest.NewRecorder()
	web.ServeHTTP(w, r)
	abortCommit.Store(false)

	if w.Code != http.StatusInternalServerError {
		t.Fatalf("failed-commit upload status = %d %s", w.Code, w.Body.String())
	}
	if n := attachmentRows(t, context.Background(), db, task); n != 0 {
		t.Fatalf("failed commit kept %d attachment rows", n)
	}
	data, err := os.ReadFile(blob)
	if err != nil || !bytes.Equal(data, body) {
		t.Fatalf("failed commit discarded the published bytes: %v", err)
	}
	for _, name := range blobFiles(t, dir) {
		if len(name) > 0 && name[0] == '.' {
			t.Fatalf("staged blob left behind: %s", name)
		}
	}
}
