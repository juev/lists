package main

import (
	"database/sql"
	"encoding/hex"
	"errors"
	"maps"
	"net/url"
	"reflect"
	"slices"
	"strings"

	"github.com/juev/lists/web/internal/caldav"
)

type calDAVCalendarMapping struct{ id, sent, tag, token, cache string }

func (s calDAVExchange) syncCalendars(home string, found []caldav.Calendar) (map[string]string, registerSyncReport, error) {
	var report registerSyncReport
	known, err := s.calendarMappings()
	if err != nil {
		return nil, report, err
	}
	byList := make(map[string]caldav.Calendar, len(found))
	var order []string
	for _, calendar := range found {
		child, inside := strings.CutPrefix(calendar.Href, home)
		name, err := url.PathUnescape(strings.TrimSuffix(child, "/"))
		if !inside || err != nil || name == "" || name == "." || name == ".." || strings.ContainsAny(name, "/\\") {
			return nil, report, errors.New("CalDAV discovery returned a calendar outside its collection")
		}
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
	gone, err := s.confirmMissingCalendars(known, byList)
	if err != nil {
		return nil, report, err
	}
	if err := s.relocateCalendarItems(known, byList, gone); err != nil {
		return nil, report, err
	}

	for _, id := range order {
		calendar := byList[id]
		applied, err := s.mergeCalendar(id, calendar, known[calendar.Href].sent)
		report.Pulled += applied
		if err != nil {
			return nil, report, err
		}
	}
	reads := map[string]calDAVRead{}
	multiget := true
	for _, id := range order {
		calendar := byList[id]
		var retired bool
		if err := s.db.QueryRowContext(s.ctx, `SELECT EXISTS(SELECT 1 FROM lists WHERE id=? AND deleted=1)`, id).Scan(&retired); err != nil {
			return nil, report, err
		}
		read, applied, err := s.pullCalendar(id, calendar, known[calendar.Href], retired, &multiget)
		report.Pulled += applied
		if err != nil {
			return nil, report, err
		}
		if read != nil {
			reads[calendar.Href] = *read
		}
	}
	pulled, err := s.reconcileCalendarReads(reads, gone, byList)
	report.Pulled += pulled
	if err != nil {
		return nil, report, err
	}
	if _, err := s.db.ExecContext(s.ctx, `INSERT INTO meta(key,value) VALUES ('caldav_home',?)
		ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE value<>excluded.value`, home); err != nil {
		return nil, report, err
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
	rows, err := s.db.QueryContext(s.ctx, `SELECT c.href,c.list_id,coalesce(c.sent,''),coalesce(c.tag,''),coalesce(c.token,''),coalesce(m.value,'')
		FROM caldav_calendars c LEFT JOIN meta m ON m.key=? || c.href`, calDAVReadKeyPrefix)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	mappings := map[string]calDAVCalendarMapping{}
	for rows.Next() {
		var href string
		var mapping calDAVCalendarMapping
		if err := rows.Scan(&href, &mapping.id, &mapping.sent, &mapping.tag, &mapping.token, &mapping.cache); err != nil {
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
	if remote.Href == "" && id != "inbox" && fields.flag("deleted") {
		return "", false, nil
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

func (s calDAVExchange) confirmMissingCalendars(known map[string]calDAVCalendarMapping, current map[string]caldav.Calendar) (map[string]string, error) {
	gone := map[string]string{}
	for _, href := range slices.Sorted(maps.Keys(known)) {
		id := known[href].id
		if current[id].Href == href {
			continue
		}
		missing, err := caldav.CollectionMissing(s.ctx, s.address, s.user, s.password, href)
		if err != nil {
			return nil, err
		}
		if !missing {
			return nil, errors.New("a known CalDAV calendar is absent from discovery but still exists")
		}
		var pending bool
		if err := s.db.QueryRowContext(s.ctx, `SELECT EXISTS(SELECT 1 FROM meta WHERE key GLOB ? AND
			(instr(json_extract(value,'$.Source'),?)=1 OR json_extract(value,'$.Calendar')=?))`,
			s.moveScope+"*", href, href).Scan(&pending); err != nil {
			return nil, err
		}
		if pending {
			return nil, errors.New("CalDAV calendar disappeared while a task move was pending")
		}
		gone[href] = id
	}
	return gone, nil
}

func (s calDAVExchange) relocateCalendarItems(known map[string]calDAVCalendarMapping, current map[string]caldav.Calendar, gone map[string]string) error {
	if len(gone) == 0 {
		return nil
	}
	tx, err := s.db.BeginTx(s.ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, old := range slices.Sorted(maps.Keys(gone)) {
		id := gone[old]
		href := current[id].Href
		if href == "" {
			continue
		}
		mapping, exists := known[href]
		if !exists {
			mapping = calDAVCalendarMapping{id: id, sent: known[old].sent}
			known[href] = mapping
		}
		if _, err := tx.ExecContext(s.ctx, `INSERT INTO caldav_calendars(href,list_id,sent) VALUES(?,?,nullif(?,''))
			ON CONFLICT(href) DO NOTHING`, href, id, mapping.sent); err != nil {
			return err
		}
		// Preserve the previous body for C8/C9 and C23, but fetch a fresh
		// version before reconciling or writing anything under the new href.
		if _, err := tx.ExecContext(s.ctx, `UPDATE caldav_items AS i
			SET href=? || substr(i.href,length(?)+1),calendar=?,etag='',synced=NULL
			WHERE i.calendar=? AND instr(i.href,?)=1
			AND NOT EXISTS(SELECT 1 FROM caldav_items WHERE href=? || substr(i.href,length(?)+1))`,
			href, old, href, old, old, href, old); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func (s calDAVExchange) forgetMissingCalendars(tx *sql.Tx, gone map[string]string, current map[string]caldav.Calendar) (int, error) {
	w := registerProjector{ctx: s.ctx, tx: tx}
	changed := map[string]string{}
	for _, href := range slices.Sorted(maps.Keys(gone)) {
		id := gone[href]
		if err := w.exec(`DELETE FROM caldav_calendars WHERE href=?`, href); err != nil {
			return 0, err
		}
		if id == "inbox" || current[id].Href != "" {
			continue
		}
		var live bool
		if err := tx.QueryRowContext(s.ctx, `SELECT EXISTS(SELECT 1 FROM lists WHERE id=? AND deleted=0)`, id).Scan(&live); err != nil {
			return 0, err
		}
		if !live {
			continue
		}
		if _, err := writeFieldTx(s.ctx, tx, "list", id, "deleted", "true", "", s.now); err != nil {
			return 0, err
		}
		changed[id] = id
	}
	if len(changed) != 0 {
		if err := w.tree(nil, changed); err != nil {
			return 0, err
		}
	}
	return len(changed), nil
}

func (s calDAVExchange) retireCalendars(calendars map[string]string) (int, error) {
	var removed int
	for _, id := range slices.Sorted(maps.Keys(calendars)) {
		href := calendars[id]
		var candidate bool
		if err := s.db.QueryRowContext(s.ctx, `SELECT EXISTS(SELECT 1 FROM lists WHERE id=? AND deleted=1)
			AND NOT EXISTS(SELECT 1 FROM caldav_items WHERE calendar=?)`, id, href).Scan(&candidate); err != nil {
			return removed, err
		}
		if !candidate {
			continue
		}
		deleted, err := caldav.DeleteEmptyCalendar(s.ctx, s.address, s.user, s.password, href)
		if err != nil {
			return removed, err
		}
		if deleted {
			removed++
			if _, err := s.db.ExecContext(s.ctx, `DELETE FROM caldav_calendars WHERE href=? AND list_id=?`, href, id); err != nil {
				return removed, err
			}
		}
	}
	return removed, nil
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
