package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"log"
	"net/http"
	"slices"
	"time"
	"unicode/utf8"

	"github.com/juev/lists/web/internal/store"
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
	since := p.lastTick
	p.lastTick = now
	if since.IsZero() || !now.After(since) {
		return
	}
	if earliest := now.Add(-10 * time.Minute); since.Before(earliest) {
		since = earliest
	}
	p.mu.Lock()
	browsers := slices.Clone(p.browsers)
	p.mu.Unlock()
	for _, browser := range browsers {
		if ctx.Err() != nil {
			return
		}
		offset := time.Duration(browser.Offset) * time.Minute
		if browser.Zone != nil {
			if place, err := time.LoadLocation(*browser.Zone); err == nil {
				_, seconds := now.In(place).Zone()
				offset = time.Duration(seconds/60) * time.Minute
			}
		}
		due, err := store.DueNotifications(ctx, db, since.UTC().Add(offset), now.UTC().Add(offset), browser.Leads, browser.AllDay, browser.Summary)
		if err != nil {
			log.Print("lists-web: could not plan push notifications")
			return
		}
		for _, notification := range due {
			if ctx.Err() != nil {
				return
			}
			title := notification.Title
			if len(title) > 1500 {
				end := 1500
				for !utf8.RuneStart(title[end]) {
					end--
				}
				title = title[:end]
			}
			payload, _ := json.Marshal(map[string]any{
				"key": notification.Key, "kind": notification.Kind, "title": title,
				"due": notification.Due, "task": notification.Task, "count": notification.Count,
			})
			status, err := p.deliver(ctx, browser, notification.Key, payload)
			if status == http.StatusNotFound || status == http.StatusGone {
				if err := p.dropGone(browser); err != nil {
					log.Print("lists-web: could not remove expired push subscription")
				}
				break
			}
			if err != nil || status < 200 || status >= 300 {
				log.Print("lists-web: could not deliver push notification")
			}
		}
	}
}
