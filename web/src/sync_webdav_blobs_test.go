package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/juev/lists/web/internal/store"
)

func TestExchangePlainWebDAVBlobsWithRust(t *testing.T) {
	cli, dav := os.Getenv("LISTS_RUST_READER"), os.Getenv("LISTS_RUST_WEBDAV")
	if cli == "" || dav == "" {
		t.Skip("set LISTS_RUST_READER and LISTS_RUST_WEBDAV to the compiled Rust examples")
	}
	dir := t.TempDir()
	upstream := startRustWebDAV(t, dav, dir)
	var corruptStage, loseReply atomic.Bool
	var staged, moves atomic.Int32
	var putLength atomic.Int64
	var stallDelete atomic.Bool
	deleteStarted := make(chan string, 1)
	deleteReleased := make(chan struct{})
	releaseDelete := sync.OnceFunc(func() { close(deleteReleased) })
	proxy := &httputil.ReverseProxy{
		Rewrite: func(req *httputil.ProxyRequest) { req.SetURL(upstream) },
		ModifyResponse: func(response *http.Response) error {
			request := response.Request
			if response.StatusCode/100 != 2 || !strings.HasPrefix(request.URL.Path, "/vault/lists/blobs/") {
				return nil
			}
			if request.Method == http.MethodPut && strings.HasSuffix(request.URL.Path, ".part") {
				staged.Add(1)
				putLength.Store(request.ContentLength)
				if corruptStage.CompareAndSwap(true, false) {
					file := filepath.Join(dir, strings.TrimPrefix(request.URL.Path, "/"))
					body, err := os.ReadFile(file)
					if err != nil {
						return err
					}
					if len(body) == 0 {
						return errors.New("the incoming test upload was empty")
					}
					body[len(body)-1] ^= 0xff
					return os.WriteFile(file, body, 0600)
				}
			}
			if request.Method == "MOVE" {
				moves.Add(1)
				if loseReply.CompareAndSwap(true, false) {
					return errors.New("attachment publication response interrupted")
				}
			}
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) {
			http.Error(w, "attachment publication response interrupted", http.StatusBadGateway)
		},
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/vault/lists/blobs/") &&
			!strings.HasSuffix(r.URL.Path, ".part") && stallDelete.CompareAndSwap(true, false) {
			deleteStarted <- r.URL.Path
			select {
			case <-deleteReleased:
			case <-r.Context().Done():
				return
			}
		}
		proxy.ServeHTTP(w, r)
	}))
	defer server.Close()
	address := server.URL + "/vault/"
	rust := rustWebDAVCLI(t, cli)
	goDir, rustDir := t.TempDir(), t.TempDir()
	goTask := strings.TrimSpace(rust(goDir, "add", "Local blob"))
	rust(goDir, "webdav", address, "user")
	rust(goDir, "sync")
	rust(rustDir, "webdav", address, "user")
	rust(rustDir, "sync")
	rustTask := strings.TrimSpace(rust(rustDir, "add", "Remote blob"))
	goBody := bytes.Repeat([]byte("Содержимое Go\n"), 24_000)
	rustBody := bytes.Repeat([]byte("Содержимое Rust\n"), 25_000)
	source := t.TempDir()
	attach := func(data, task, name string, body []byte) string {
		t.Helper()
		file := filepath.Join(source, name)
		if err := os.WriteFile(file, body, 0600); err != nil {
			t.Fatal(err)
		}
		rust(data, "attach", task, file)
		return fmt.Sprintf("%x", sha256.Sum256(body))
	}
	goDigest := attach(goDir, goTask, "go.txt", goBody)
	rustDigest := attach(rustDir, rustTask, "rust.txt", rustBody)
	rust(rustDir, "sync")

	db := importOpen(t, goDir)
	local := openFolderTestRoot(t, goDir)
	fields := func() {
		t.Helper()
		if _, err := exchangePlainWebDAVRegisters(t.Context(), db, address, "user", "secret", time.Now()); err != nil {
			t.Fatal(err)
		}
	}
	blobs := func() syncBlobReport {
		t.Helper()
		report, err := exchangePlainWebDAVBlobs(t.Context(), db, local, address, "user", "secret", 0)
		if err != nil {
			t.Fatal(err)
		}
		return report
	}
	fields()
	remoteFile := func(digest string) string {
		return filepath.Join(dir, "vault", "lists", "blobs", digest[:2], digest)
	}
	corrupt := bytes.Clone(rustBody)
	corrupt[len(corrupt)-1] ^= 0xff
	if err := os.WriteFile(remoteFile(rustDigest), corrupt, 0600); err != nil {
		t.Fatal(err)
	}
	corruptStage.Store(true)
	report := blobs()
	if report.Uploaded != 0 || report.Downloaded != 0 || report.Waiting != 2 || len(report.Problems) != 2 {
		t.Fatalf("expected two withheld attachments: %+v", report)
	}
	for _, problem := range report.Problems {
		if !strings.Contains(problem.Error(), "SHA-256") {
			t.Fatalf("wanted a digest error, got %v", problem)
		}
	}
	localDownload := filepath.Join(goDir, "blobs", rustDigest)
	for _, name := range []string{localDownload, remoteFile(goDigest)} {
		if _, err := os.Stat(name); !errors.Is(err, fs.ErrNotExist) {
			t.Fatalf("digest mismatch left published bytes at %s: %v", name, err)
		}
	}
	if got := syncMergeText(t, db, `SELECT count(*) FROM blobs_uploaded`); got != "0" {
		t.Fatalf("digest mismatches were acknowledged: %s", got)
	}
	if err := os.WriteFile(remoteFile(rustDigest), rustBody, 0600); err != nil {
		t.Fatal(err)
	}
	loseReply.Store(true)
	report = blobs()
	if report.Uploaded != 0 || report.Downloaded != 1 || report.Waiting != 1 || len(report.Problems) != 1 ||
		!strings.Contains(report.Problems[0].Error(), "HTTP 502") {
		t.Fatalf("expected a download and an unconfirmed upload: %+v", report)
	}
	if got := folderTestRead(t, localDownload); !bytes.Equal(got, rustBody) {
		t.Fatal("Go saved a different attachment")
	}
	if got := folderTestRead(t, remoteFile(goDigest)); !bytes.Equal(got, goBody) {
		t.Fatal("WebDAV did not retain the Go attachment")
	}
	if got := syncMergeText(t, db, `SELECT count(*) FROM blobs_uploaded WHERE sha256=?`, goDigest); got != "0" {
		t.Fatalf("the lost MOVE reply acknowledged the upload: %s", got)
	}
	report = blobs()
	if report.Uploaded != 0 || report.Downloaded != 0 || report.Waiting != 0 || len(report.Problems) != 0 ||
		staged.Load() != 2 || moves.Load() != 1 || putLength.Load() != int64(len(goBody)) {
		t.Fatalf("retry should verify the existing attachment without uploading it again: %+v; PUTs=%d, MOVEs=%d, length=%d",
			report, staged.Load(), moves.Load(), putLength.Load())
	}
	if got := syncMergeText(t, db, `SELECT count(*) FROM blobs_uploaded WHERE sha256=?`, goDigest); got != "1" {
		t.Fatalf("the retry did not acknowledge the upload: %s", got)
	}
	rust(rustDir, "sync")
	if got := folderTestRead(t, filepath.Join(rustDir, "blobs", goDigest)); !bytes.Equal(got, goBody) {
		t.Fatal("Rust received a different attachment")
	}

	if n, err := purgeTasks(t.Context(), db, time.Now(), "t.id=?", goTask); err != nil || n != 1 {
		t.Fatalf("purge uploaded task: %d, %v", n, err)
	}
	fields()
	stallDelete.Store(true)
	cleanupCtx, cancelCleanup := context.WithTimeout(t.Context(), 15*time.Second)
	cleanupDone := make(chan struct{})
	var cleanupReport syncBlobReport
	var cleanupErr error
	go func() {
		defer close(cleanupDone)
		cleanupReport, cleanupErr = exchangePlainWebDAVBlobs(cleanupCtx, db, local, address, "user", "secret", 0)
	}()
	defer func() {
		releaseDelete()
		cancelCleanup()
		<-cleanupDone
	}()
	select {
	case path := <-deleteStarted:
		if want := "/vault/lists/blobs/" + goDigest[:2] + "/" + goDigest; path != want {
			t.Fatalf("DELETE stalled at %s, want %s", path, want)
		}
	case <-cleanupDone:
		t.Fatalf("WebDAV cleanup finished without the expected DELETE: %+v, %v", cleanupReport, cleanupErr)
	case <-cleanupCtx.Done():
		t.Fatal("timed out waiting for the WebDAV DELETE")
	}

	// The upload must commit a new reference before the DELETE can finish.
	uploadCtx, cancelUpload := context.WithTimeout(cleanupCtx, 5*time.Second)
	history := uploadHistory{mu: &sync.Mutex{}, record: func([]taskEdit) {}}
	added, err := addAttachment(uploadCtx, db, goDir, rustTask, "reattached.txt",
		filepath.Join(source, "go.txt"), store.Limits{}, history)
	cancelUpload()
	if err != nil {
		t.Fatalf("Go upload did not finish while the WebDAV DELETE was stalled: %v", err)
	}
	releaseDelete()
	<-cleanupDone
	if cleanupErr != nil || cleanupReport.Waiting != 0 || len(cleanupReport.Problems) != 0 {
		t.Fatalf("WebDAV cleanup: %+v, %v", cleanupReport, cleanupErr)
	}
	if _, err := os.Stat(remoteFile(goDigest)); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("S48 did not remove the unneeded WebDAV blob: %v", err)
	}
	if got := syncMergeText(t, db, `SELECT value || ':' || dirty FROM fields WHERE kind='blob' AND id=? AND field='gone'`, goDigest); got != "true:1" {
		t.Fatalf("S48 did not queue a removal register: %q", got)
	}
	download := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/file?task="+url.QueryEscape(rustTask)+"&id="+url.QueryEscape(added.ID), nil)
	serveAttachment(download, req, db, goDir, nil)
	if download.Code != http.StatusOK || !bytes.Equal(download.Body.Bytes(), goBody) {
		t.Fatalf("local attachment after WebDAV DELETE: HTTP %d (%d bytes)", download.Code, download.Body.Len())
	}
	if report := blobs(); report.Uploaded != 1 || report.Waiting != 0 || len(report.Problems) != 0 {
		t.Fatalf("next blob pass did not re-upload the attachment: %+v", report)
	}
	if got := folderTestRead(t, remoteFile(goDigest)); !bytes.Equal(got, goBody) {
		t.Fatal("re-uploaded WebDAV attachment differs from the original")
	}
}
