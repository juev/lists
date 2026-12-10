package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/juev/lists/web/internal/store"
	"github.com/juev/lists/web/internal/webdav"
)

const (
	webSyncQuiet          = 2 * time.Second
	webSyncInterval       = time.Minute
	webSyncRequestTimeout = 2 * time.Minute
)

var errWebSyncFailed = errors.New("synchronization failed")

type webSyncRuntime struct {
	ctx      context.Context
	db       *sql.DB
	root     *os.Root
	config   webSyncConfig
	maxFile  uint64
	fields   chan struct{}
	edits    chan struct{}
	contents chan struct{}
	pruning  sync.RWMutex
	fetches  sync.Map // digest -> *attachmentFetch
	nudges   *syncNudges
}

func newWebSyncRuntime(ctx context.Context, db *sql.DB, root *os.Root, config webSyncConfig, maxFile uint64) *webSyncRuntime {
	if config.Kind == "" || config.Kind == "off" {
		return nil
	}
	return &webSyncRuntime{ctx: ctx, db: db, root: root, config: config, maxFile: maxFile,
		fields: make(chan struct{}, 1), edits: make(chan struct{}, 1), contents: make(chan struct{}, 1)}
}

func (s *webSyncRuntime) edited() {
	if s != nil {
		select {
		case s.edits <- struct{}{}:
		default:
		}
	}
}

func (s *webSyncRuntime) run(quiet, interval time.Duration) {
	timer := time.NewTimer(quiet) // Sync at startup as well as after local edits.
	defer timer.Stop()
	periodic := time.NewTicker(interval)
	defer periodic.Stop()
	var folderTicks <-chan time.Time
	if s.config.Kind == "folder" {
		folder := time.NewTicker(quiet)
		defer folder.Stop()
		folderTicks = folder.C
	}
	var workers sync.WaitGroup
	defer workers.Wait()
	if s.config.Kind != "caldav" {
		workers.Go(s.runContents)
	}
	var nudges <-chan struct{}
	if s.nudges != nil {
		nudges = s.nudges.incoming
		workers.Go(s.nudges.listen)
		workers.Go(s.nudges.send)
		workers.Go(s.nudges.register)
	}
	previousFiles, observing := s.folderFiles()
	for {
		select {
		case <-s.ctx.Done():
			return
		case <-s.edits:
			timer.Reset(quiet)
		case <-timer.C:
			_, _ = s.syncNow(s.ctx, time.Now(), nil)
		case <-periodic.C:
			_, _ = s.syncNow(s.ctx, time.Now(), nil)
		case <-nudges:
			_, _ = s.syncNow(s.ctx, time.Now(), nil)
		case <-folderTicks:
			if files, ok := s.folderFiles(); ok {
				changed := observing && !slices.Equal(files, previousFiles)
				previousFiles, observing = files, true
				if changed {
					_, _ = s.syncNow(s.ctx, time.Now(), nil)
				}
			}
		}
	}
}

func (s *webSyncRuntime) folderFiles() ([]string, bool) {
	if s.config.Kind != "folder" {
		return nil, false
	}
	folder, err := os.OpenRoot(s.config.Path)
	if err != nil {
		return nil, false
	}
	defer folder.Close()
	files, err := (folderSyncFiles{folder}).List("lists/log")
	return files, err == nil
}

// syncNow shares the field-pass gate between the API and the scheduler. The
// caller may have lost its session while queued, so authorize after admission.
func (s *webSyncRuntime) syncNow(ctx context.Context, now time.Time, authorize func() error) (registerSyncReport, error) {
	if s == nil {
		if authorize != nil {
			return registerSyncReport{}, authorize()
		}
		return registerSyncReport{}, nil
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	stop := context.AfterFunc(s.ctx, cancel)
	defer stop()
	select {
	case <-ctx.Done():
		return registerSyncReport{}, ctx.Err()
	case s.fields <- struct{}{}:
	}
	defer func() { <-s.fields }()
	if err := ctx.Err(); err != nil {
		return registerSyncReport{}, err
	}
	if authorize != nil {
		if err := authorize(); err != nil {
			return registerSyncReport{}, err
		}
	}
	report, err := s.exchangeFields(ctx, now)
	if err := ctx.Err(); err != nil {
		return report, err
	}
	var moveProblems calDAVMoveProblems
	if err != nil && !errors.As(err, &moveProblems) {
		// Network and filesystem errors can contain deployment details.
		failure := fmt.Errorf("%s %w", s.config.Kind, errWebSyncFailed)
		if statusErr := s.saveStatus(ctx, now.Location(), failure.Error(), ""); statusErr != nil {
			return report, statusErr
		}
		return report, failure
	}
	if err := s.saveStatus(ctx, now.Location(), "", moveProblems); err != nil {
		return report, err
	}
	if s.config.Kind != "caldav" {
		select {
		case s.contents <- struct{}{}:
		default:
		}
	}
	return report, nil
}

func (s *webSyncRuntime) saveStatus(ctx context.Context, zone *time.Location, failure string, moveProblems calDAVMoveProblems) error {
	const writeError = `INSERT INTO meta(key,value) VALUES ('sync_error',?)
		ON CONFLICT(key) DO UPDATE SET value=excluded.value`
	if failure != "" {
		_, err := s.db.ExecContext(ctx, writeError, failure)
		return syncStatusError(err)
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return syncStatusError(err)
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `INSERT INTO meta(key,value) VALUES ('sync_ok',?)
		ON CONFLICT(key) DO UPDATE SET value=excluded.value`, time.Now().In(zone).Format("2006-01-02T15:04")); err != nil {
		return syncStatusError(err)
	}
	var problem string
	if s.config.Kind == "caldav" {
		if err := tx.QueryRowContext(ctx, `SELECT coalesce('not read, the rest is in sync: ' ||
			group_concat(href || ' ' || problem, '; ' ORDER BY href),'')
			FROM caldav_items WHERE problem IS NOT NULL`).Scan(&problem); err != nil {
			return syncStatusError(err)
		}
	}
	if moveProblems != "" {
		problem = strings.TrimPrefix(problem+"; "+moveProblems.Error(), "; ")
	}
	if problem != "" {
		_, err = tx.ExecContext(ctx, writeError, problem)
	} else {
		_, err = tx.ExecContext(ctx, `DELETE FROM meta WHERE key='sync_error'`)
	}
	if err != nil {
		return syncStatusError(err)
	}
	return syncStatusError(tx.Commit())
}

func syncStatusError(err error) error {
	if err != nil {
		return errors.New("could not save sync status")
	}
	return nil
}

func (s *webSyncRuntime) exchangeFields(ctx context.Context, now time.Time) (registerSyncReport, error) {
	if s.config.Kind == "caldav" {
		return (calDAVExchange{ctx: ctx, db: s.db, root: s.root, address: s.config.URL,
			user: s.config.User, password: s.config.password, now: now, nudges: s.nudges}).run()
	}
	files, err := s.openFiles(ctx, true)
	if err != nil {
		return registerSyncReport{}, err
	}
	if files.folder != nil {
		defer files.folder.Close()
	}
	report, err := exchangeRegisters(ctx, s.db, files.registers, now, files.verify)
	if err == nil && s.nudges != nil {
		s.nudges.enqueue(report.Pushed > 0, s.refreshFileAddresses)
	}
	return report, err
}

func (s *webSyncRuntime) refreshFileAddresses(ctx context.Context, pushed bool) {
	p := s.nudges
	if !pushed && !p.unsettled {
		endpoint, _ := p.subscription()
		if published, pending, err := p.fileRegistration(ctx); err != nil || !pending && endpoint == published {
			return
		}
	}
	files, err := s.openFiles(ctx, false)
	if err != nil {
		return
	}
	if files.folder != nil {
		defer files.folder.Close()
	}
	_ = p.syncFileAddresses(ctx, files, pushed)
}

func (s *webSyncRuntime) runContents() {
	for {
		select {
		case <-s.ctx.Done():
			return
		case <-s.contents:
			s.exchangeContents()
		}
	}
}

func (s *webSyncRuntime) exchangeContents() {
	files, err := s.openFiles(s.ctx, false)
	if err != nil {
		return // Attachments stay waiting and can be retried after the next field pass.
	}
	if files.folder != nil {
		defer files.folder.Close()
	}
	report, _ := exchangeSyncBlobs(s.ctx, s.db, s.root, files.blobs, s.maxFile, files.verify, &s.pruning)
	if report.Uploaded > 0 && s.nudges != nil {
		s.nudges.enqueue(true, s.refreshFileAddresses)
	}
}

func (s *webSyncRuntime) canFetchAttachments() bool {
	return s != nil && (s.config.Kind == "folder" || s.config.Kind == "webdav")
}

type attachmentFetch struct {
	done chan struct{}
	err  error
}

func (s *webSyncRuntime) fetchAttachment(ctx context.Context, digest string) error {
	if !store.ValidBlobDigest(digest) {
		return errors.New("invalid attachment hash")
	}
	fetch := &attachmentFetch{done: make(chan struct{})}
	if active, exists := s.fetches.LoadOrStore(digest, fetch); exists {
		fetch := active.(*attachmentFetch)
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-fetch.done:
			return fetch.err
		}
	}
	defer s.fetches.Delete(digest)
	defer close(fetch.done)
	fetch.err = s.downloadAttachment(ctx, digest)
	return fetch.err
}

func (s *webSyncRuntime) downloadAttachment(ctx context.Context, digest string) error {
	blobs, err := attachmentBlobs(s.root)
	if err != nil {
		return err
	}
	defer blobs.Close()
	// Another request or the background pass may have filled the cache
	// since the handler first looked for the file.
	file, err := openPinnedRegular(blobs, digest)
	if err == nil {
		return file.Close()
	}
	if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	var goneStamp string
	if err := s.db.QueryRowContext(ctx, `SELECT coalesce((SELECT stamp FROM fields
		WHERE kind='blob' AND id=? AND field='gone'),'')`, digest).Scan(&goneStamp); err != nil {
		return err
	}
	files, err := s.openFiles(ctx, false)
	if err != nil {
		// A missing vault is not a missing file within a verified vault.
		return errors.New("could not open attachment storage")
	}
	if files.folder != nil {
		defer files.folder.Close()
	}
	// A removal in flight can invalidate the remote copy. Fetch the bytes
	// without waiting, but leave the acknowledgement to a later pass.
	canAcknowledge := s.pruning.TryRLock()
	if canAcknowledge {
		defer s.pruning.RUnlock()
	}
	checkBinding := func() error {
		if err := files.verify(); err != nil {
			return err
		}
		return checkBlobBinding(s.root, blobs)
	}
	if _, err := downloadSyncBlob(ctx, blobs, files.blobs, digest, s.maxFile, checkBinding); err != nil {
		return err
	}
	if !canAcknowledge {
		return nil
	}
	_, err = acknowledgeSyncBlob(ctx, s.db, digest, goneStamp)
	return err
}

type webSyncFiles struct {
	folder    *os.Root
	registers syncFiles
	blobs     syncBlobFiles
	verify    func() error
}

func (s *webSyncRuntime) openFiles(ctx context.Context, fieldPass bool) (webSyncFiles, error) {
	var sealed bool
	if err := s.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM meta WHERE key='sealed_vault' AND value<>'')`).Scan(&sealed); err != nil {
		return webSyncFiles{}, err
	}
	cfg := s.config
	if cfg.Kind == "folder" {
		folder, err := os.OpenRoot(cfg.Path)
		if err != nil {
			return webSyncFiles{}, err
		}
		if sealed {
			files, err := openSealedFolder(ctx, s.db, folder, cfg.passphrase)
			if err != nil {
				folder.Close()
				return webSyncFiles{}, err
			}
			return webSyncFiles{folder, files, files, files.checkVault}, nil
		}
		files := folderSyncFiles{folder}
		vault, err := openPlainSyncBinding(ctx, s.db, files, cfg.Kind, folderBindingMatch(folder), fieldPass, cfg.passphrase == "")
		if err != nil {
			folder.Close()
			return webSyncFiles{}, err
		}
		return webSyncFiles{folder, files, files, func() error { return verifyPlainVault(files, vault) }}, nil
	}
	if sealed {
		files, err := openSealedWebDAV(ctx, s.db, cfg.URL, cfg.User, cfg.password, cfg.passphrase)
		if err != nil {
			return webSyncFiles{}, err
		}
		return webSyncFiles{nil, files, files, files.checkVault}, nil
	}
	remote, err := webdav.Open(ctx, cfg.URL, cfg.User, cfg.password)
	if err != nil {
		return webSyncFiles{}, err
	}
	vault, err := openPlainSyncBinding(ctx, s.db, remote, cfg.Kind, webDAVBindingMatch(remote), fieldPass, cfg.passphrase == "")
	if err != nil {
		return webSyncFiles{}, err
	}
	return webSyncFiles{nil, remote, webDAVBlobFiles{remote}, func() error { return verifyPlainVault(remote, vault) }}, nil
}

func (s *webSyncRuntime) waitingAttachments(ctx context.Context) (int, error) {
	if !s.canFetchAttachments() {
		return 0, nil
	}
	wanted, err := listWantedSyncBlobs(ctx, s.db)
	if err != nil {
		return 0, err
	}
	blobs, err := attachmentBlobs(s.root)
	if err != nil {
		return 0, err
	}
	defer blobs.Close()
	var waiting int
	for _, file := range wanted {
		if !file.uploaded {
			waiting++
			continue
		}
		if info, err := blobs.Lstat(file.digest); err != nil || !info.Mode().IsRegular() {
			waiting++
		}
	}
	return waiting, nil
}
