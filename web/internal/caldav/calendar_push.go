package caldav

import (
	"context"
	"encoding/xml"
	"errors"
	"net/http"
	"strings"
)

const calendarPushProp = `<l:push xmlns:l="https://evsyukov.org/ns/lists"/>`

// ErrCalendarPushRejected means the server explicitly refused the optional property.
var ErrCalendarPushRejected = errors.New("CalDAV server refused the push property")

// ReadCalendarPush fetches the latest table and collection ETag before updating the table.
// A missing property is empty; a missing collection or failed property read is an error.
func ReadCalendarPush(ctx context.Context, address, user, password, href string) (string, string, error) {
	c, err := openDAV(address, user, password)
	if err != nil {
		return "", "", err
	}
	target, err := directory(c.base, href)
	if err != nil {
		return "", "", err
	}
	rows, err := c.propfind(ctx, target, "0", calendarPushProp+`<d:getetag/>`)
	if err != nil || len(rows) != 1 {
		return "", "", errors.New("CalDAV server did not return the push property listing")
	}
	row := rows[0]
	confirmed, err := directory(target, row.Href)
	if err != nil || confirmed.EscapedPath() != target.EscapedPath() || row.Status != "" && !propOK(row.Status) {
		return "", "", errors.New("CalDAV server did not confirm the push property collection")
	}
	var value, etag string
	var seenPush, anyOK bool
	for _, prop := range row.Props {
		ok := propOK(prop.Status)
		anyOK = anyOK || ok
		if prop.Prop.Push != nil {
			if seenPush || !ok && propStatusCode(prop.Status) != http.StatusNotFound {
				return "", "", errors.New("CalDAV server did not return the push property value")
			}
			seenPush = true
			if ok {
				value = strings.TrimSpace(*prop.Prop.Push)
			}
		}
		if ok && prop.Prop.ETag != "" {
			if etag != "" {
				return "", "", errors.New("CalDAV server returned conflicting collection versions")
			}
			etag = strings.TrimSpace(prop.Prop.ETag)
		}
	}
	if !seenPush && !anyOK {
		return "", "", errors.New("CalDAV server did not confirm the push property read")
	}
	return value, etag, nil
}

// SetCalendarPush writes only the C22 property. The caller reads it back because
// some servers return an empty 207 or accept a custom property without saving it.
func SetCalendarPush(ctx context.Context, address, user, password, href, etag, value string) error {
	c, err := openDAV(address, user, password)
	if err != nil {
		return err
	}
	target, err := directory(c.base, href)
	if err != nil {
		return err
	}
	// shortcut: without a strong ETag the fresh read narrows the race, but
	// only a server that versions the property can guard the update atomically.
	var body strings.Builder
	body.WriteString(`<d:propertyupdate xmlns:d="DAV:" xmlns:l="https://evsyukov.org/ns/lists"><d:set><d:prop><l:push>`)
	xml.EscapeText(&body, []byte(value))
	body.WriteString(`</l:push></d:prop></d:set></d:propertyupdate>`)
	headers := http.Header{"Content-Type": {"application/xml; charset=utf-8"}}
	if StrongETag(etag) {
		headers.Set("If-Match", etag)
	}
	r, err := c.request(ctx, "PROPPATCH", target, body.String(), headers)
	if err != nil {
		return errors.New("CalDAV server could not be reached to update the push property")
	}
	defer r.Body.Close()
	switch r.StatusCode {
	case http.StatusPreconditionFailed:
		return ErrConflict
	case http.StatusForbidden, http.StatusMethodNotAllowed, http.StatusNotImplemented:
		return ErrCalendarPushRejected
	case http.StatusMultiStatus:
		if r.ContentLength == 0 {
			return nil // Confirmation comes from the read-back.
		}
	default:
		return errors.New("CalDAV server did not confirm the push property update")
	}
	rows, err := readMultiStatus(r.Body)
	if err != nil || len(rows) != 1 {
		return errors.New("CalDAV server did not return a push property update status")
	}
	row := rows[0]
	confirmed, err := directory(target, row.Href)
	if err != nil || confirmed.EscapedPath() != target.EscapedPath() || row.Status != "" && !propOK(row.Status) {
		return errors.New("CalDAV server did not confirm the push property collection")
	}
	var code int
	var seenPush bool
	for _, prop := range row.Props {
		if prop.Prop.Push != nil {
			if seenPush {
				return errors.New("CalDAV server returned conflicting push property statuses")
			}
			seenPush = true
			code = propStatusCode(prop.Status)
		}
	}
	switch {
	case code >= 200 && code < 300:
		return nil
	case code == http.StatusPreconditionFailed:
		return ErrConflict
	case code == http.StatusForbidden, code == http.StatusNotFound, code == http.StatusMethodNotAllowed, code == http.StatusNotImplemented:
		return ErrCalendarPushRejected
	default:
		return errors.New("CalDAV server did not return a push property update status")
	}
}
