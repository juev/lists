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
	var props strings.Builder
	props.WriteString("<d:displayname>")
	xml.EscapeText(&props, []byte(name))
	props.WriteString("</d:displayname>")
	if color != "" {
		props.WriteString("<a:calendar-color>")
		xml.EscapeText(&props, []byte(color))
		props.WriteString("</a:calendar-color>")
	}
	props.WriteString(`<c:supported-calendar-component-set><c:comp name="VTODO"/></c:supported-calendar-component-set>`)
	body := `<c:mkcalendar xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:a="http://apple.com/ns/ical/"><d:set><d:prop>` + props.String() + `</d:prop></d:set></c:mkcalendar>`
	headers := http.Header{"Content-Type": {"application/xml; charset=utf-8"}, "If-None-Match": {"*"}}
	r, err := c.request(ctx, "MKCALENDAR", target, body, headers)
	if err != nil {
		return "", err
	}
	r.Body.Close()
	if r.StatusCode != http.StatusCreated {
		return "", fmt.Errorf("CalDAV MKCALENDAR: HTTP %d", r.StatusCode)
	}
	if state != "" {
		var patch strings.Builder
		patch.WriteString(`<d:propertyupdate xmlns:d="DAV:" xmlns:l="https://evsyukov.org/ns/lists"><d:set><d:prop><l:state>`)
		xml.EscapeText(&patch, []byte(state))
		patch.WriteString(`</l:state></d:prop></d:set></d:propertyupdate>`)
		// C1: refusing the optional property must not undo the standard calendar.
		if r, err := c.request(ctx, "PROPPATCH", target, patch.String(), http.Header{"Content-Type": {"application/xml; charset=utf-8"}}); err == nil {
			r.Body.Close()
		}
	}
	return target.EscapedPath(), nil
}
