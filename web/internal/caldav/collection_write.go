package caldav

import (
	"context"
	"encoding/xml"
	"errors"
	"fmt"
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
