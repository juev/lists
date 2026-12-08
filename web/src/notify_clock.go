package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"log"
	"net/http"
	"slices"
	"time"
	_ "time/tzdata"
	"unicode/utf8"

	"github.com/juev/lists/core"
)

func (p *pushRegistry) run(ctx context.Context, db *sql.DB) {
	p.tick(ctx, db, time.Now())
	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			p.tick(ctx, db, time.Now())
		}
	}
}

func (p *pushRegistry) tick(ctx context.Context, db *sql.DB, now time.Time) {
	since := p.last
	p.last = now
	if since.IsZero() || !now.After(since) {
		return
	}
	if earliest := now.Add(-10 * time.Minute); since.Before(earliest) {
		since = earliest
	}
	p.mu.Lock()
	browsers := slices.Clone(p.browsers)
	p.mu.Unlock()
	for _, b := range browsers {
		if ctx.Err() != nil {
			return
		}
		offset := time.Duration(b.Offset) * time.Minute
		if b.Zone != nil {
			if loc, err := time.LoadLocation(*b.Zone); err == nil {
				_, seconds := now.In(loc).Zone()
				offset = time.Duration(seconds/60) * time.Minute
			}
		}
		due, err := core.DueNotifications(ctx, db, since.UTC().Add(offset), now.UTC().Add(offset), b.Leads, b.AllDay, b.Summary)
		if err != nil {
			log.Print("could not plan push notifications")
			return
		}
		for _, n := range due {
			if ctx.Err() != nil {
				return
			}
			title := n.Title
			if len(title) > 1500 {
				n := 1500
				for !utf8.RuneStart(title[n]) {
					n--
				}
				title = title[:n]
			}
			payload, _ := json.Marshal(map[string]any{"key": n.Key, "kind": n.Kind, "title": title, "due": n.Due, "task": n.Task, "count": n.Count})
			status, err := p.deliver(ctx, b, n.Key, payload)
			if status == http.StatusNotFound || status == http.StatusGone {
				if p.dropGone(b) != nil {
					log.Print("could not remove expired push subscription")
				}
				break
			}
			if err != nil || status < 200 || status >= 300 {
				log.Print("could not deliver push notification")
			}
		}
	}
}
