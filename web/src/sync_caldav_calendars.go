package main

import (
	"encoding/hex"
	"errors"
	"reflect"
	"strings"

	"github.com/juev/lists/web/internal/caldav"
)

type calDAVCalendarMapping struct{ id, sent string }

func (s calDAVExchange) syncCalendars(home string, found []caldav.Calendar) (map[string]string, registerSyncReport, error) {
	var report registerSyncReport
	known, err := s.calendarMappings()
	if err != nil {
		return nil, report, err
	}
	byList := make(map[string]caldav.Calendar, len(found))
	var order []string
	for _, calendar := range found {
		id := known[calendar.Href].id
		if id == "" {
			id = calDAVListID(calendar.Href)
		}
		if _, duplicate := byList[id]; duplicate {
			return nil, report, errors.New("more than one CalDAV calendar maps to the same list")
		}
		byList[id] = calendar
		order = append(order, id)
	}
	for href, mapping := range known {
		if byList[mapping.id].Href != href {
			// C24 needs positive evidence about moved and missing collections.
			return nil, report, errors.New("a known CalDAV calendar changed address or disappeared")
		}
	}
	for _, id := range order {
		calendar := byList[id]
		applied, err := s.mergeCalendar(id, calendar, known[calendar.Href].sent)
		if err != nil {
			return nil, report, err
		}
		report.Pulled += applied
	}
	lists, err := s.calendarListIDs()
	if err != nil {
		return nil, report, err
	}
	locations := make(map[string]string, len(lists))
	for _, id := range lists {
		calendar := byList[id]
		href, wrote, err := s.publishCalendar(home, id, calendar, known[calendar.Href].sent)
		if err != nil {
			return nil, report, err
		}
		if href != "" {
			locations[id] = href
		}
		if wrote {
			report.Pushed++
		}
	}
	return locations, report, nil
}

func (s calDAVExchange) calendarMappings() (map[string]calDAVCalendarMapping, error) {
	rows, err := s.db.QueryContext(s.ctx, `SELECT href,list_id,coalesce(sent,'') FROM caldav_calendars`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	mappings := map[string]calDAVCalendarMapping{}
	for rows.Next() {
		var href string
		var mapping calDAVCalendarMapping
		if err := rows.Scan(&href, &mapping.id, &mapping.sent); err != nil {
			return nil, err
		}
		mappings[href] = mapping
	}
	return mappings, rows.Err()
}

func (s calDAVExchange) calendarListIDs() ([]string, error) {
	rows, err := s.db.QueryContext(s.ctx, `SELECT id FROM lists ORDER BY id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var lists []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		lists = append(lists, id)
	}
	return lists, rows.Err()
}

func (s calDAVExchange) publishCalendar(home, id string, remote caldav.Calendar, sent string) (string, bool, error) {
	// The collection state uses the same per-field registers as VTODO.
	tx, err := s.db.BeginTx(s.ctx, nil)
	if err != nil {
		return "", false, err
	}
	defer tx.Rollback()
	fields, err := (registerProjector{ctx: s.ctx, tx: tx}).registers("list", id)
	if err != nil {
		return "", false, err
	}
	if id != "inbox" && fields.flag("deleted") {
		// Leave collection retirement to C15 reconciliation.
		return remote.Href, false, nil
	}
	regs, err := calDAVRegisters(fields)
	if err != nil {
		return "", false, err
	}
	if err := tx.Commit(); err != nil {
		return "", false, err
	}
	state, err := caldav.EncodeListState(regs)
	if err != nil {
		return "", false, err
	}
	href := remote.Href
	name, color := fields.text("name"), calDAVColor(fields.text("color"))
	if id == "inbox" {
		name = "Inbox"
	}
	wrote := false
	if href == "" {
		slug := id
		if id == "inbox" {
			slug = "lists-inbox"
		}
		href, err = caldav.CreateCalendar(s.ctx, s.address, s.user, s.password, home, slug, name, color, state)
		wrote = true
	} else {
		var patchName, patchColor, patchState string
		if name != remote.Name || (color != "" && color != calDAVColor(remote.Color)) {
			patchName, patchColor = name, color
		}
		if remote.State == "" && sent != state ||
			remote.State != "" && remote.State != state && !reflect.DeepEqual(caldav.DecodeListState(remote.State), regs) {
			patchState = state
		}
		if patchName != "" || patchColor != "" || patchState != "" {
			err = caldav.UpdateCalendar(s.ctx, s.address, s.user, s.password, href, patchName, patchColor, patchState)
			wrote = true
		}
	}
	if err != nil {
		return "", false, err
	}
	if wrote || sent != state {
		_, err = s.db.ExecContext(s.ctx, `INSERT INTO caldav_calendars(href,list_id,sent) VALUES(?,?,?)
			ON CONFLICT(href) DO UPDATE SET list_id=excluded.list_id,sent=excluded.sent`, href, id, state)
	}
	return href, wrote, err
}

func (s calDAVExchange) mergeCalendar(id string, calendar caldav.Calendar, sent string) (int, error) {
	tx, err := s.db.BeginTx(s.ctx, nil)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()
	w := registerProjector{ctx: s.ctx, tx: tx}
	fields, err := w.registers("list", id)
	if err != nil {
		return 0, err
	}
	known := len(fields.value) != 0
	var changed int
	if state := caldav.DecodeListState(calendar.State); state != nil {
		changed, err = w.mergeRegisters(appendCalDAVRegisters(nil, "list", id, state))
		if err != nil {
			return 0, err
		}
		fields = calDAVReference(state)
	} else if sent := caldav.DecodeListState(sent); sent != nil {
		// Compare standard properties with the last publication when the
		// server does not keep the private state.
		fields = calDAVReference(sent)
	}
	var edits []newTaskField
	if id != "inbox" {
		name := calendar.Name
		if !known && name == "" && fields.text("name") == "" {
			name = "Calendar"
		}
		if name != "" && name != fields.text("name") {
			edits = append(edits, newTaskField{"name", name})
		}
		if !known && fields.text("pos") == "" {
			var last string
			if err := tx.QueryRowContext(s.ctx, `SELECT coalesce(max(pos),'') FROM lists WHERE id!='inbox'`).Scan(&last); err != nil {
				return 0, err
			}
			edits = append(edits, newTaskField{"pos", taskPosition(last, "")})
		}
	}
	if color := calDAVColor(calendar.Color); color != "" && color != calDAVColor(fields.text("color")) {
		edits = append(edits, newTaskField{"color", color})
	}
	if len(edits) > 0 {
		clock, err := writeClock(s.ctx, tx)
		if err != nil {
			return 0, err
		}
		writer := importWriter{registerProjector: w, clock: clock, now: s.now}
		if err := writer.set("list", id, edits...); err != nil {
			return 0, err
		}
		if err := w.projectList(id); err != nil {
			return 0, err
		}
		if err := w.tree(nil, map[string]string{id: id}); err != nil {
			return 0, err
		}
	}
	if err := w.exec(`INSERT INTO caldav_calendars(href,list_id) VALUES(?,?) ON CONFLICT(href) DO NOTHING`, calendar.Href, id); err != nil {
		return 0, err
	}
	return changed + len(edits), tx.Commit()
}

func calDAVListID(href string) string {
	dir := strings.TrimRight(href, "/")
	slug := dir[strings.LastIndexByte(dir, '/')+1:]
	if slug == "lists-inbox" {
		return "inbox"
	}
	hexID := strings.TrimPrefix(slug, "urn:uuid:")
	if strings.HasPrefix(slug, "{") && strings.HasSuffix(slug, "}") {
		hexID = slug[1 : len(slug)-1]
	}
	if len(hexID) == 36 && hexID[8] == '-' && hexID[13] == '-' && hexID[18] == '-' && hexID[23] == '-' {
		hexID = strings.ReplaceAll(hexID, "-", "")
	}
	if len(hexID) == 32 {
		if _, err := hex.DecodeString(hexID); err == nil {
			return slug
		}
	}
	const namespaceURL = "\x6b\xa7\xb8\x11\x9d\xad\x11\xd1\x80\xb4\x00\xc0\x4f\xd4\x30\xc8"
	return calDAVNameUUID(namespaceURL, href)
}

func calDAVColor(value string) string {
	runes := []rune(value)
	return strings.ToUpper(string(runes[:min(7, len(runes))]))
}
