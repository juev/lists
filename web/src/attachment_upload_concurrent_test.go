package main

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"strconv"
	"sync"
	"testing"
)

// TestConcurrentIdenticalUploadsBothSucceed keeps the concurrent-writer
// behaviour: two uploads of the same bytes to different tasks race, one may
// find the digest name already linked, and both must commit. The loser either
// accepts the very descriptor it verified or re-verifies the name outside the
// lock once and retries; neither regular-file size nor a stale name may fail
// it.
func TestConcurrentIdenticalUploadsBothSucceed(t *testing.T) {
	db, cli, dir, first := taskStore(t)
	second := seedUploadTask(t, cli, dir, "Concurrent identical target")
	t.Setenv("TMPDIR", t.TempDir())
	web := webRoutes("test", db, dir, "fixture-only", false, fixtureLimits())
	cookie := loginUploadWeb(t, web)

	const rounds = 8
	for round := 0; round < rounds; round++ {
		body := []byte(uploadPDF + "concurrent identical round " + strconv.Itoa(round))
		start := make(chan struct{})
		var wg sync.WaitGroup
		var a, b *httptest.ResponseRecorder
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			a = goUpload(t, web, cookie, first, "a.pdf", bytes.NewReader(body), int64(len(body)))
		}()
		go func() {
			defer wg.Done()
			<-start
			b = goUpload(t, web, cookie, second, "b.pdf", bytes.NewReader(body), int64(len(body)))
		}()
		close(start)
		wg.Wait()
		if a.Code != http.StatusOK || b.Code != http.StatusOK {
			t.Fatalf("round %d: concurrent identical uploads = %d/%s and %d/%s, want both 200",
				round, a.Code, a.Body.String(), b.Code, b.Body.String())
		}
	}
	if rows := attachmentRows(t, t.Context(), db, first); rows != rounds {
		t.Fatalf("first task holds %d attachments, want %d", rows, rounds)
	}
	if rows := attachmentRows(t, t.Context(), db, second); rows != rounds {
		t.Fatalf("second task holds %d attachments, want %d", rows, rounds)
	}
	if files := blobFiles(t, dir); len(files) != rounds {
		t.Fatalf("blobs = %v, want one per round", files)
	}
}
