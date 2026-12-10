package caldav

import (
	"context"
	"encoding/xml"
	"errors"
	"fmt"
	"mime"
	"net/http"
	"net/url"
	"strings"
)

// CreateCalendar creates a VTODO collection without modifying an existing one.
func CreateCalendar(ctx context.Context, address, user, password, home, slug, name, color, state string) (string, error) {
	if slug == "" || slug == "." || slug == ".." || strings.ContainsAny(slug, "/\\") {
		return "", errors.New("invalid CalDAV calendar name")
	}
	c, err := openDAV(address, user, password)
	if err != nil {
		return "", err
	}
	parent, err := directory(c.base, home)
	if err != nil {
		return "", err
	}
	target, err := reference(parent, "./"+url.PathEscape(slug)+"/")
	if err != nil {
		return "", err
	}
	body := `<c:mkcalendar xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:a="http://apple.com/ns/ical/"><d:set><d:prop>` + standardCalendarProps(name, color) +
		`<c:supported-calendar-component-set><c:comp name="VTODO"/></c:supported-calendar-component-set></d:prop></d:set></c:mkcalendar>`
	headers := http.Header{"Content-Type": {"application/xml; charset=utf-8"}, "If-None-Match": {"*"}}
	r, err := c.request(ctx, "MKCALENDAR", target, body, headers)
	if err != nil {
		return "", err
	}
	r.Body.Close()
	if r.StatusCode != http.StatusCreated {
		return "", fmt.Errorf("CalDAV MKCALENDAR: HTTP %d", r.StatusCode)
	}
	return target.EscapedPath(), c.patchCalendarState(ctx, target, state)
}

// CollectionMissing reports only an explicit 404 on a depth-zero collection probe.
func CollectionMissing(ctx context.Context, address, user, password, href string) (bool, error) {
	c, err := openDAV(address, user, password)
	if err != nil {
		return false, err
	}
	target, err := directory(c.base, href)
	if err != nil {
		return false, err
	}
	const body = `<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>`
	r, err := c.request(ctx, "PROPFIND", target, body, http.Header{
		"Depth": {"0"}, "Content-Type": {"application/xml; charset=utf-8"},
	})
	if err != nil {
		return false, err
	}
	defer r.Body.Close()
	switch r.StatusCode {
	case http.StatusNotFound:
		return true, nil
	case http.StatusMultiStatus:
		return false, nil
	default:
		return false, fmt.Errorf("CalDAV collection check: HTTP %d", r.StatusCode)
	}
}

// DeleteEmptyCalendar deletes only a confirmed empty version of a calendar.
func DeleteEmptyCalendar(ctx context.Context, address, user, password, href string) (bool, error) {
	c, err := openDAV(address, user, password)
	if err != nil {
		return false, err
	}
	target, err := directory(c.base, href)
	if err != nil {
		return false, err
	}
	rows, err := c.propfind(ctx, target, "1", `<d:resourcetype/><d:getetag/>`)
	if err != nil || len(rows) != 1 {
		return false, err
	}
	row := rows[0]
	confirmed, err := directory(target, row.Href)
	if err != nil || confirmed.EscapedPath() != target.EscapedPath() || row.Status != "" && !propOK(row.Status) {
		return false, errors.New("CalDAV server did not confirm the collection listing")
	}
	var calendar bool
	var etag string
	for _, prop := range row.Props {
		if !propOK(prop.Status) {
			return false, nil
		}
		calendar = calendar || prop.Prop.Type.Calendar != nil
		if tag := strings.TrimSpace(prop.Prop.ETag); tag != "" {
			if etag != "" {
				return false, nil
			}
			etag = tag
		}
	}
	if !calendar || !StrongETag(etag) {
		return false, nil
	}
	empty, err := c.confirmEmptyCalendar(ctx, target, etag)
	if err != nil || !empty {
		return false, err
	}
	deleted, err := c.deleteVersion(ctx, target, etag)
	if errors.Is(err, ErrConflict) {
		return false, nil
	}
	return deleted, err
}

func (c *davClient) confirmEmptyCalendar(ctx context.Context, target *url.URL, etag string) (bool, error) {
	// Radicale 3.8.2 can compute the PROPFIND ETag after enumerating children.
	// Its collection GET reads the export and ETag under the same lock.
	r, err := c.request(ctx, http.MethodGet, target, "", http.Header{
		"Accept": {"text/calendar"}, "Cache-Control": {"no-cache"},
	})
	if err != nil {
		return false, err
	}
	defer r.Body.Close()
	tags := r.Header.Values("ETag")
	mediaType, _, mediaErr := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if r.StatusCode != http.StatusOK || len(tags) != 1 || tags[0] != etag || mediaErr != nil || mediaType != "text/calendar" {
		return false, nil
	}
	body, err := readLimited(r.Body, maxObjectSize)
	if errors.Is(err, errResponseTooLarge) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	calendar, err := ParseCalendar(string(body))
	return err == nil && len(calendar.Children) == 0, nil
}

// UpdateCalendar writes standard and optional properties independently, so a server
// that rejects the private state can still retain the name and colour.
func UpdateCalendar(ctx context.Context, address, user, password, href, name, color, state string) error {
	c, err := openDAV(address, user, password)
	if err != nil {
		return err
	}
	target, err := directory(c.base, href)
	if err != nil {
		return err
	}
	if name != "" || color != "" {
		r, err := c.patchCalendar(ctx, target, standardCalendarProps(name, color))
		if err != nil {
			return err
		}
		defer r.Body.Close()
		if r.StatusCode != http.StatusMultiStatus {
			return fmt.Errorf("CalDAV PROPPATCH: HTTP %d", r.StatusCode)
		}
		rows, err := readMultiStatus(r.Body)
		if err != nil {
			return err
		}
		if len(rows) != 1 || len(rows[0].Props) == 0 || rows[0].Status != "" && !propOK(rows[0].Status) {
			return errors.New("CalDAV server did not apply the standard calendar properties")
		}
		confirmed, err := directory(target, rows[0].Href)
		if err != nil || confirmed.EscapedPath() != target.EscapedPath() {
			return errors.New("CalDAV server confirmed properties for the wrong calendar")
		}
		for _, prop := range rows[0].Props {
			if !propOK(prop.Status) {
				return errors.New("CalDAV server refused a standard calendar property")
			}
		}
	}
	return c.patchCalendarState(ctx, target, state)
}

func standardCalendarProps(name, color string) string {
	var props strings.Builder
	props.WriteString("<d:displayname>")
	xml.EscapeText(&props, []byte(name))
	props.WriteString("</d:displayname>")
	if color != "" {
		props.WriteString("<a:calendar-color>")
		xml.EscapeText(&props, []byte(color))
		props.WriteString("</a:calendar-color>")
	}
	return props.String()
}

func (c *davClient) patchCalendarState(ctx context.Context, target *url.URL, state string) error {
	if state == "" {
		return nil
	}
	var patch strings.Builder
	patch.WriteString("<l:state>")
	xml.EscapeText(&patch, []byte(state))
	patch.WriteString("</l:state>")
	r, err := c.patchCalendar(ctx, target, patch.String())
	if err != nil {
		return err
	}
	defer r.Body.Close()
	switch r.StatusCode {
	case http.StatusMultiStatus, http.StatusForbidden, http.StatusMethodNotAllowed, http.StatusNotImplemented:
		// C1: a server may refuse the optional property and keep the calendar.
		return nil
	default:
		return fmt.Errorf("CalDAV PROPPATCH: HTTP %d", r.StatusCode)
	}
}

func (c *davClient) patchCalendar(ctx context.Context, target *url.URL, props string) (*http.Response, error) {
	body := `<d:propertyupdate xmlns:d="DAV:" xmlns:a="http://apple.com/ns/ical/" xmlns:l="https://evsyukov.org/ns/lists"><d:set><d:prop>` + props + `</d:prop></d:set></d:propertyupdate>`
	return c.request(ctx, "PROPPATCH", target, body, http.Header{"Content-Type": {"application/xml; charset=utf-8"}})
}
