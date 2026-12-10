package main

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io/fs"
	"log"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/juev/lists/web/internal/hlc"
	"github.com/juev/lists/web/internal/ntfy"
)

const (
	nudgeRetry       = 10 * time.Second
	nudgeWorkTimeout = 10 * time.Second
	nudgeDir         = "lists/push"
	pendingNudgeKey  = "go_push_pending"
)

type syncNudges struct {
	ctx    context.Context
	db     *sql.DB
	client *ntfy.Client
	device string

	// The registration worker serializes reconciliation. The subscription takes a
	// snapshot of its endpoint and cancels that attempt when it changes.
	unsettled   bool
	mu          sync.Mutex
	endpoint    string
	topicCtx    context.Context
	cancelTopic context.CancelFunc
	catchUp     bool
	refresh     func(context.Context, bool)
	pushed      bool

	incoming      chan struct{}
	outgoing      chan []string
	registrations chan struct{}
	refused       atomic.Uint32
}

func openSyncNudges(ctx, openCtx context.Context, db *sql.DB, client *ntfy.Client) (*syncNudges, error) {
	p := &syncNudges{ctx: ctx, db: db, client: client,
		incoming: make(chan struct{}, 1), outgoing: make(chan []string, 1), registrations: make(chan struct{}, 1)}
	tx, err := db.BeginTx(openCtx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	if err := tx.QueryRowContext(openCtx, `SELECT value FROM meta WHERE key='device'`).Scan(&p.device); err != nil {
		return nil, err
	}
	if !hlc.ValidDeviceID(p.device) {
		return nil, errors.New("invalid device ID for sync nudges")
	}
	server := client.Server()
	if server == "" {
		if _, err := tx.ExecContext(openCtx, `DELETE FROM meta WHERE key IN ('push_server','push_endpoint','push_unsettled')`); err != nil {
			return nil, err
		}
		return p, tx.Commit()
	}
	var topic string
	if err := tx.QueryRowContext(openCtx, `SELECT coalesce((SELECT value FROM meta WHERE key='push_topic'),'')`).Scan(&topic); err != nil {
		return nil, err
	}
	if !validNudgeTopic(topic) {
		var random [16]byte
		rand.Read(random[:])
		topic = hex.EncodeToString(random[:])
	}
	endpoint := server + "/" + topic
	if _, err := tx.ExecContext(openCtx, `INSERT INTO meta(key,value)
		VALUES ('push_topic',?),('push_server',?),('push_endpoint',?),('push_unsettled','1')
		ON CONFLICT(key) DO UPDATE SET value=excluded.value`, topic, server, endpoint); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	p.unsettled = true
	p.setEndpoint(endpoint)
	return p, nil
}

func validNudgeTopic(topic string) bool {
	if len(topic) != 32 {
		return false
	}
	for _, c := range topic {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

func (p *syncNudges) setEndpoint(endpoint string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.cancelTopic != nil {
		p.cancelTopic()
	}
	p.catchUp = p.endpoint != ""
	p.endpoint = endpoint
	p.topicCtx, p.cancelTopic = context.WithCancel(p.ctx)
}

func (p *syncNudges) subscription() (string, context.Context) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.endpoint, p.topicCtx
}

// reconcile is called by the registration worker. Only exact topic addresses
// on the configured server participate in the election.
func (p *syncNudges) reconcile(ctx context.Context, peers map[string]string) (string, error) {
	endpoint, _ := p.subscription()
	if endpoint == "" {
		return "", nil
	}
	want := endpoint
	prefix := p.client.Server() + "/"
	for device, peer := range peers {
		if device == p.device || peer >= want {
			continue
		}
		if topic, ok := strings.CutPrefix(peer, prefix); ok && validNudgeTopic(topic) {
			want = peer
		}
	}
	if want == endpoint && !p.unsettled {
		return endpoint, nil
	}
	tx, err := p.db.BeginTx(ctx, nil)
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	if want != endpoint {
		if _, err := tx.ExecContext(ctx, `UPDATE meta SET value=CASE key WHEN 'push_topic' THEN ? ELSE ? END
			WHERE key IN ('push_topic','push_endpoint')`, strings.TrimPrefix(want, prefix), want); err != nil {
			return "", err
		}
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM meta WHERE key='push_unsettled'`); err != nil {
		return "", err
	}
	if err := tx.Commit(); err != nil {
		return "", err
	}
	p.unsettled = false
	if want != endpoint {
		p.setEndpoint(want)
	}
	return want, nil
}

func (p *syncNudges) wake() {
	select {
	case p.incoming <- struct{}{}:
	default:
	}
}

// Registration is optional network work. Coalesce pending passes without
// losing the fact that a pass uploaded data, and give the worker its own deadline.
func (p *syncNudges) enqueue(pushed bool, refresh func(context.Context, bool)) {
	p.mu.Lock()
	p.pushed = p.pushed || pushed
	p.refresh = refresh
	p.mu.Unlock()
	select {
	case p.registrations <- struct{}{}:
	default:
	}
}

func (p *syncNudges) register() {
	for {
		select {
		case <-p.ctx.Done():
			return
		case <-p.registrations:
			p.mu.Lock()
			pushed, refresh := p.pushed, p.refresh
			p.pushed, p.refresh = false, nil
			p.mu.Unlock()
			if refresh != nil {
				ctx, cancel := context.WithTimeout(p.ctx, nudgeWorkTimeout)
				refresh(ctx, pushed)
				cancel()
			}
		}
	}
}

func (p *syncNudges) notify(peers map[string]string) {
	var addresses []string
	for device, address := range peers {
		if device != p.device {
			addresses = append(addresses, address)
		}
	}
	if len(addresses) != 0 {
		select {
		case p.outgoing <- addresses:
		default: // A pending nudge already asks peers to read the latest storage.
		}
	}
}

func (p *syncNudges) noteRefusal(kind uint32, refused bool) {
	if refused {
		if p.refused.Or(kind) == 0 {
			log.Print("lists-web: the push server refused access; check LISTS_PUSH_TOKEN")
		}
	} else {
		p.refused.And(^kind)
	}
}

func (p *syncNudges) send() {
	for {
		select {
		case <-p.ctx.Done():
			return
		case addresses := <-p.outgoing:
			p.client.Send(p.ctx, p.device, addresses, func(refused bool) { p.noteRefusal(1, refused) })
		}
	}
}

func (p *syncNudges) listen() {
	for p.ctx.Err() == nil {
		endpoint, ctx := p.subscription()
		if endpoint == "" {
			return
		}
		started := time.Now()
		connected := p.client.Subscribe(ctx, endpoint, p.device, func(refused bool) {
			p.noteRefusal(2, refused)
			if !refused {
				p.mu.Lock()
				if p.topicCtx == ctx && p.catchUp {
					// The new stream is listening; read anything sent in the gap.
					p.catchUp = false
					p.wake()
				}
				p.mu.Unlock()
			}
		}, p.wake)
		if ctx.Err() != nil {
			continue
		}
		retry := time.NewTimer(max(0, nudgeRetry-time.Since(started)))
		select {
		case <-ctx.Done():
			retry.Stop()
		case <-retry.C:
			if connected {
				p.wake() // An established stream may have missed a message.
			}
		}
	}
}

type fileNudge struct {
	Version int    `json:"v"`
	URL     string `json:"url"`
}

func (p *syncNudges) readFilePeers(remote syncFiles) (map[string]string, error) {
	names, err := remote.List(nudgeDir)
	if err != nil {
		return nil, err
	}
	addresses := make(map[string]string)
	for _, name := range names {
		device, ok := strings.CutSuffix(name, ".json")
		if !ok || !hlc.ValidDeviceID(device) || device == p.device {
			continue
		}
		body, err := remote.Get(nudgeDir+"/"+name, 4096)
		if err != nil {
			continue
		}
		var record fileNudge
		if json.Unmarshal(body, &record) == nil && record.Version == 1 && record.URL != "" {
			addresses[device] = record.URL
		}
	}
	return addresses, nil
}

// A file vault stores each device's address separately, using the same view as
// its logs (including encryption). A write that fails is retried next pass.
func (p *syncNudges) syncFileAddresses(ctx context.Context, files webSyncFiles, pushed bool) error {
	var peers map[string]string
	endpoint, _ := p.subscription()
	if pushed || p.unsettled {
		var err error
		peers, err = p.readFilePeers(files.registers)
		if err == nil {
			endpoint, err = p.reconcile(ctx, peers)
			if err != nil {
				return err
			}
		}
	}
	if pushed {
		defer p.notify(peers)
	}
	published, pending, err := p.fileRegistration(ctx)
	if err != nil {
		return err
	}
	if published == endpoint && !pending {
		return nil
	}
	name := nudgeDir + "/" + p.device + ".json"
	if endpoint == "" {
		if err := files.verify(); err != nil {
			return err
		}
		err := files.registers.Remove(name)
		switch {
		case errors.Is(err, fs.ErrNotExist):
		case err != nil:
			return err
		default:
			if err := files.registers.SyncDir(nudgeDir); err != nil {
				return err
			}
		}
		// A cancelled WebDAV MOVE can finish even after DELETE said the
		// address was absent. Keep rechecking while push is disabled.
		_, err = p.db.ExecContext(ctx, `DELETE FROM meta WHERE key='push_published'`)
		return err
	}
	if published == endpoint {
		// A late MOVE can overwrite an acknowledged address, too. Verify
		// our remote record when an earlier write could still take effect.
		raw, err := files.registers.Get(name, 4096)
		if err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
		var observed fileNudge
		if err == nil && json.Unmarshal(raw, &observed) == nil &&
			observed == (fileNudge{Version: 1, URL: endpoint}) {
			return nil
		}
	}
	body, err := json.Marshal(fileNudge{Version: 1, URL: endpoint})
	if err != nil {
		return err
	}
	// A server can apply a write and lose the reply. Keep the intent until
	// confirmation, so disabling push also removes an unacknowledged address.
	if _, err := p.db.ExecContext(ctx, `INSERT OR IGNORE INTO meta(key,value) VALUES (?, '1')`, pendingNudgeKey); err != nil {
		return err
	}
	if err := files.registers.Put(name, body, true, files.verify); err != nil {
		return err
	}
	tx, err := p.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `INSERT INTO meta(key,value) VALUES ('push_published',?)
		ON CONFLICT(key) DO UPDATE SET value=excluded.value`, endpoint); err != nil {
		return err
	}
	// Confirmation of this write says nothing about an earlier unconfirmed MOVE.
	if !pending {
		if _, err := tx.ExecContext(ctx, `DELETE FROM meta WHERE key=?`, pendingNudgeKey); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func (p *syncNudges) fileRegistration(ctx context.Context) (published string, pending bool, err error) {
	err = p.db.QueryRowContext(ctx, `SELECT coalesce((SELECT value FROM meta WHERE key='push_published'),''),
		EXISTS(SELECT 1 FROM meta WHERE key=?)`, pendingNudgeKey).Scan(&published, &pending)
	return
}
