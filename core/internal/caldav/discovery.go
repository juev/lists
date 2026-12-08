package caldav

import (
	"context"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

type Calendar struct{ Href, Name, Color string }

type hrefProperty struct {
	Href string `xml:"DAV: href"`
}

type response struct {
	Href  string `xml:"DAV: href"`
	Props []struct {
		Status string `xml:"DAV: status"`
		Prop   struct {
			Principal hrefProperty `xml:"DAV: current-user-principal"`
			Home      hrefProperty `xml:"urn:ietf:params:xml:ns:caldav calendar-home-set"`
			Name      string       `xml:"DAV: displayname"`
			Color     string       `xml:"http://apple.com/ns/ical/ calendar-color"`
			Type      struct {
				Calendar *struct{} `xml:"urn:ietf:params:xml:ns:caldav calendar"`
			} `xml:"DAV: resourcetype"`
			Components []struct {
				Name string `xml:"name,attr"`
			} `xml:"urn:ietf:params:xml:ns:caldav supported-calendar-component-set>comp"`
		} `xml:"DAV: prop"`
	} `xml:"DAV: propstat"`
}

const discoverProps = `<d:current-user-principal/><c:calendar-home-set/>`
const calendarProps = `<d:resourcetype/><d:displayname/><a:calendar-color/><c:supported-calendar-component-set/>`

// Discover performs the read-only CalDAV settings check and returns VTODO collections.
func Discover(ctx context.Context, address, user, password string) (string, []Calendar, error) {
	base, err := url.Parse(strings.TrimSpace(address))
	if err != nil || base.Hostname() == "" || (base.Scheme != "http" && base.Scheme != "https") || !safeReference(base) {
		return "", nil, errors.New("expected a CalDAV HTTP(S) URL without credentials, query or fragment")
	}
	if base.Scheme == "http" && user != "" && !net.ParseIP(base.Hostname()).IsLoopback() && base.Hostname() != "localhost" {
		return "", nil, errors.New("CalDAV credentials require HTTPS outside loopback")
	}
	asDirectory(base)
	client := &http.Client{Timeout: 15 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	propfind := func(target *url.URL, depth, props string) ([]response, error) {
		body := `<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:a="http://apple.com/ns/ical/"><d:prop>` + props + `</d:prop></d:propfind>`
		req, err := http.NewRequestWithContext(ctx, "PROPFIND", target.String(), strings.NewReader(body))
		if err != nil {
			return nil, err
		}
		req.Header.Set("Depth", depth)
		req.Header.Set("Content-Type", "application/xml; charset=utf-8")
		if user != "" {
			req.SetBasicAuth(user, password)
		}
		r, err := client.Do(req)
		if err != nil {
			return nil, err
		}
		defer r.Body.Close()
		if r.StatusCode != http.StatusMultiStatus {
			return nil, fmt.Errorf("CalDAV PROPFIND: HTTP %d", r.StatusCode)
		}
		// shortcut: bound buffered discovery XML, stream it before supporting unusually large home collections.
		const limit = 4 << 20
		data, err := io.ReadAll(io.LimitReader(r.Body, limit+1))
		if err != nil {
			return nil, err
		}
		if len(data) > limit {
			return nil, errors.New("CalDAV discovery response exceeds size limit")
		}
		var doc struct {
			XMLName   xml.Name   `xml:"DAV: multistatus"`
			Responses []response `xml:"DAV: response"`
		}
		if err := xml.Unmarshal(data, &doc); err != nil {
			return nil, fmt.Errorf("invalid CalDAV discovery response: %w", err)
		}
		return doc.Responses, nil
	}
	findHome := func(target *url.URL) (home, principal string, err error) {
		rows, err := propfind(target, "0", discoverProps)
		if err != nil {
			return "", "", err
		}
		for _, row := range rows {
			href, err := directory(target, row.Href)
			if err != nil {
				return "", "", err
			}
			if href.EscapedPath() != target.EscapedPath() {
				continue
			}
			for _, prop := range row.Props {
				if propOK(prop.Status) {
					if prop.Prop.Home.Href != "" {
						home = prop.Prop.Home.Href
					}
					if prop.Prop.Principal.Href != "" {
						principal = prop.Prop.Principal.Href
					}
				}
			}
		}
		return home, principal, nil
	}
	home, principal, err := findHome(base)
	if err != nil {
		return "", nil, err
	}
	location := base
	if home == "" && principal != "" {
		location, err = directory(base, principal)
		if err != nil {
			return "", nil, err
		}
		home, _, err = findHome(location)
		if err != nil {
			return "", nil, err
		}
	}
	collection := base
	if home != "" {
		collection, err = directory(location, home)
		if err != nil {
			return "", nil, err
		}
	}
	rows, err := propfind(collection, "1", calendarProps)
	if err != nil {
		return "", nil, err
	}
	var out []Calendar
	for _, row := range rows {
		var cal Calendar
		var calendar, todo bool
		for _, prop := range row.Props {
			if !propOK(prop.Status) {
				continue
			}
			p := prop.Prop
			calendar = calendar || p.Type.Calendar != nil
			for _, comp := range p.Components {
				todo = todo || strings.EqualFold(comp.Name, "VTODO")
			}
			if p.Name != "" {
				cal.Name = strings.TrimSpace(p.Name)
			}
			if p.Color != "" {
				cal.Color = strings.TrimSpace(p.Color)
			}
		}
		if !calendar || !todo {
			continue
		}
		href, err := directory(collection, row.Href)
		if err != nil {
			return "", nil, err
		}
		cal.Href = href.EscapedPath()
		if cal.Href != collection.EscapedPath() {
			out = append(out, cal)
		}
	}
	return collection.EscapedPath(), out, nil
}

func propOK(status string) bool {
	parts := strings.Fields(status)
	if len(parts) < 2 {
		return false
	}
	code, err := strconv.Atoi(parts[1])
	return err == nil && code >= 200 && code < 300
}

func safeReference(u *url.URL) bool {
	return u.User == nil && u.Opaque == "" && u.RawQuery == "" && !u.ForceQuery && u.Fragment == ""
}

func directory(base *url.URL, href string) (*url.URL, error) {
	href = strings.TrimSpace(href)
	u, err := base.Parse(href)
	if err != nil || href == "" || !safeReference(u) || u.Scheme != base.Scheme || !strings.EqualFold(u.Host, base.Host) {
		return nil, errors.New("invalid or cross-origin CalDAV href")
	}
	asDirectory(u)
	return u, nil
}

func asDirectory(u *url.URL) {
	// Preserve escaped path segments when appending the slash.
	if !strings.HasSuffix(u.EscapedPath(), "/") {
		if u.RawPath != "" {
			u.RawPath += "/"
		}
		u.Path += "/"
	}
}
