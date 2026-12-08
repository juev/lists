package store

import (
	"context"
	"crypto/sha1"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"time"

	"github.com/juev/lists/core/internal/caldav"
	"github.com/juev/lists/core/internal/ordering"
)

func updateCalDAVCalendar(ctx context.Context, db *sql.DB, address, user, password, id string, remote caldav.Calendar) (bool, error) {
	if calDAVListID(remote.Href) != id {
		return false, errors.New("CalDAV collection does not match the list ID")
	}
	local, _, err := readCalDAVList(ctx, db, id)
	if err != nil {
		return false, err
	}

	var sent sql.NullString
	if err := db.QueryRowContext(ctx, `SELECT sent FROM caldav_calendars WHERE href=? AND list_id=?`, remote.Href, id).Scan(&sent); err != nil && !errors.Is(err, sql.ErrNoRows) {
		return false, err
	}
	publishState := remote.State != local.State && !reflect.DeepEqual(caldav.DecodeListState(remote.State), caldav.DecodeListState(local.State))
	if remote.State == "" {
		publishState = sent.String != local.State
	}
	standard := local.Name != remote.Name || local.Color != "" && local.Color != calDAVColor(remote.Color)
	if !standard && !publishState {
		return false, nil
	}
	patchName, patchColor, patchState := "", "", ""
	if standard {
		patchName, patchColor = local.Name, local.Color
	}
	if publishState {
		patchState = local.State
	}
	if err := caldav.UpdateCalendar(ctx, address, user, password, remote.Href, patchName, patchColor, patchState); err != nil {
		return false, err
	}
	return true, saveCalDAVCalendarState(ctx, db, remote.Href, id, local.State)
}

func createCalDAVCalendar(ctx context.Context, db *sql.DB, address, user, password, home, id string) (string, error) {
	local, deleted, err := readCalDAVList(ctx, db, id)
	if err != nil {
		return "", err
	}
	if deleted {
		return "", sql.ErrNoRows
	}
	slug := id
	if id == "inbox" {
		slug = "lists-inbox"
	}
	href, err := caldav.CreateCalendar(ctx, address, user, password, home, slug, local.Name, local.Color, local.State)
	if err != nil {
		return "", err
	}
	return href, saveCalDAVCalendarState(ctx, db, href, id, local.State)
}

func readCalDAVList(ctx context.Context, db *sql.DB, id string) (caldav.Calendar, bool, error) {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return caldav.Calendar{}, false, err
	}
	defer tx.Rollback()
	fields, err := loadFields(ctx, tx, "list", id)
	if err != nil {
		return caldav.Calendar{}, false, err
	}
	if len(fields) == 0 && id != "inbox" {
		return caldav.Calendar{}, false, sql.ErrNoRows
	}
	if err := tx.Commit(); err != nil {
		return caldav.Calendar{}, false, err
	}
	regs, err := calDAVRegisters(fields)
	if err != nil {
		return caldav.Calendar{}, false, err
	}
	raw, err := json.Marshal(regs)
	if err != nil {
		return caldav.Calendar{}, false, err
	}
	name := fields.text("name")
	if id == "inbox" {
		name = "Inbox"
	}
	return caldav.Calendar{Name: name, Color: calDAVColor(fields.text("color")), State: base64.StdEncoding.EncodeToString(raw)}, fields.flag("deleted"), nil
}

func saveCalDAVCalendarState(ctx context.Context, db *sql.DB, href, id, state string) error {
	return writeTransaction(ctx, db, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `INSERT INTO caldav_calendars(href,list_id,sent) VALUES(?,?,?)
			ON CONFLICT(href) DO UPDATE SET list_id=excluded.list_id,sent=excluded.sent`, href, id, state)
		return err
	})
}

func mergeCalDAVCalendar(ctx context.Context, db *sql.DB, remote caldav.Calendar, now time.Time) (string, error) {
	id := calDAVListID(remote.Href)
	err := writeTransaction(ctx, db, func(tx *sql.Tx) error {
		fields, err := loadFields(ctx, tx, "list", id)
		if err != nil {
			return err
		}
		known := len(fields) != 0
		if state := caldav.DecodeListState(remote.State); state != nil {
			if _, err := applyCalDAVRegisters(ctx, tx, "list", id, state); err != nil {
				return err
			}
			fields = make(storedFields, len(state))
			for key, pair := range state {
				fields[key] = storedField{value: string(pair[0])}
			}
		}
		var edits []taskField
		if id != "inbox" {
			name := remote.Name
			if name == "" && !known && fields.text("name") == "" {
				name = "Calendar"
			}
			if name != "" && name != fields.text("name") {
				edits = append(edits, taskField{"name", name})
			}
			if !known && fields.text("pos") == "" {
				var last sql.NullString
				if err := tx.QueryRowContext(ctx, `SELECT max(pos) FROM lists WHERE id!='inbox'`).Scan(&last); err != nil {
					return err
				}
				edits = append(edits, taskField{"pos", ordering.Between(last.String, "")})
			}
		}
		if color := calDAVColor(remote.Color); color != "" && color != calDAVColor(fields.text("color")) {
			edits = append(edits, taskField{"color", color})
		}
		if len(edits) != 0 {
			clock, err := loadWriteClock(ctx, tx)
			if err != nil {
				return err
			}
			if err := writeFields(ctx, tx, clock, now, "list", id, edits); err != nil {
				return err
			}
			if err := materializeEntity(ctx, tx, "list", id); err != nil {
				return err
			}
		}
		_, err = tx.ExecContext(ctx, `INSERT INTO caldav_calendars(href,list_id) VALUES(?,?)
			ON CONFLICT(href) DO UPDATE SET list_id=excluded.list_id WHERE list_id!=excluded.list_id`, remote.Href, id)
		return err
	})
	return id, err
}

func calDAVColor(s string) string {
	runes := []rune(s)
	return strings.ToUpper(string(runes[:min(7, len(runes))]))
}

func calDAVListID(href string) string {
	path := strings.TrimRight(href, "/")
	slug := path[strings.LastIndexByte(path, '/')+1:]
	if slug == "lists-inbox" {
		return "inbox"
	}
	hexID := slug
	if s, ok := strings.CutPrefix(hexID, "urn:uuid:"); ok {
		hexID = s
	} else if s, ok := strings.CutPrefix(hexID, "{"); ok {
		if s, ok := strings.CutSuffix(s, "}"); ok {
			hexID = s
		}
	}
	if len(hexID) == 36 && hexID[8] == '-' && hexID[13] == '-' && hexID[18] == '-' && hexID[23] == '-' {
		hexID = strings.ReplaceAll(hexID, "-", "")
	}
	if len(hexID) == 32 {
		if _, err := hex.DecodeString(hexID); err == nil {
			return slug
		}
	}
	return calDAVNameUUID("\x6b\xa7\xb8\x11\x9d\xad\x11\xd1\x80\xb4\x00\xc0\x4f\xd4\x30\xc8", href)
}

func calDAVNameUUID(namespace, value string) string {
	// Rust derives foreign list IDs and unsafe object names with UUID v5.
	sum := sha1.Sum([]byte(namespace + value))
	sum[6] = sum[6]&0x0f | 0x50
	sum[8] = sum[8]&0x3f | 0x80
	return formatUUID([16]byte(sum[:16]))
}
