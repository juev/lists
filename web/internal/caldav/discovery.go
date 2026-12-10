package caldav

import (
	"context"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

type Calendar struct {
	Href, Name, Color, State string
	Tag, Token               string // Tag is getctag, with sync-token as its fallback.
	Push                     string // Base64-encoded C22 device address table.
}

type hrefProperty struct {
	Href string `xml:"DAV: href"`
}

type response struct {
	Href   string `xml:"DAV: href"`
	Status string `xml:"DAV: status"`
	Props  []struct {
		Status string `xml:"DAV: status"`
		Prop   struct {
			Principal hrefProperty `xml:"DAV: current-user-principal"`
			Home      hrefProperty `xml:"urn:ietf:params:xml:ns:caldav calendar-home-set"`
			Name      string       `xml:"DAV: displayname"`
			Color     string       `xml:"http://apple.com/ns/ical/ calendar-color"`
			State     string       `xml:"https://evsyukov.org/ns/lists state"`
			Push      *string      `xml:"https://evsyukov.org/ns/lists push"`
			ETag      string       `xml:"DAV: getetag"`
			Tag       string       `xml:"http://calendarserver.org/ns/ getctag"`
			Token     string       `xml:"DAV: sync-token"`
			Type      struct {
				Collection *struct{} `xml:"DAV: collection"`
				Calendar   *struct{} `xml:"urn:ietf:params:xml:ns:caldav calendar"`
			} `xml:"DAV: resourcetype"`
			Components []struct {
				Name string `xml:"name,attr"`
			} `xml:"urn:ietf:params:xml:ns:caldav supported-calendar-component-set>comp"`
		} `xml:"DAV: prop"`
	} `xml:"DAV: propstat"`
}

const discoverProps = `<d:current-user-principal/><c:calendar-home-set/>`
const calendarStampProps = `<cs:getctag xmlns:cs="http://calendarserver.org/ns/"/><d:sync-token/>`
const calendarProps = `<d:resourcetype/><d:displayname/><a:calendar-color/><c:supported-calendar-component-set/>` + calendarStampProps + `<l:state xmlns:l="https://evsyukov.org/ns/lists"/>` + calendarPushProp

type davClient struct {
	base           *url.URL
	client         http.Client
	user, password string
}

func openDAV(address, user, password string) (*davClient, error) {
	base, err := url.Parse(strings.TrimSpace(address))
	if err != nil || base.Hostname() == "" || (base.Scheme != "http" && base.Scheme != "https") || !safeReference(base) {
		return nil, errors.New("expected a CalDAV HTTP(S) URL without credentials, query or fragment")
	}
	asDirectory(base)
	client := http.Client{Timeout: 15 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	return &davClient{base: base, client: client, user: user, password: password}, nil
}

func (c *davClient) request(ctx context.Context, method string, target *url.URL, body string, headers http.Header) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, method, target.String(), strings.NewReader(body))
	if err != nil {
		return nil, err
	}
	for name, values := range headers {
		req.Header[name] = values
	}
	if c.user != "" {
		req.SetBasicAuth(c.user, c.password)
	}
	return c.client.Do(req)
}

type propfindStatusError int

func (e propfindStatusError) Error() string {
	return fmt.Sprintf("CalDAV PROPFIND: HTTP %d", e)
}

func (c *davClient) propfind(ctx context.Context, target *url.URL, depth, props string) ([]response, error) {
	body := `<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:a="http://apple.com/ns/ical/"><d:prop>` + props + `</d:prop></d:propfind>`
	r, err := c.request(ctx, "PROPFIND", target, body, http.Header{
		"Depth": {depth}, "Content-Type": {"application/xml; charset=utf-8"},
		"Cache-Control": {"no-cache"},
	})
	if err != nil {
		return nil, err
	}
	defer r.Body.Close()
	if r.StatusCode != http.StatusMultiStatus {
		return nil, propfindStatusError(r.StatusCode)
	}
	return readMultiStatus(r.Body)
}

func readMultiStatus(body io.Reader) ([]response, error) {
	// shortcut: bound buffered DAV XML, stream it before supporting unusually large collections.
	data, err := readLimited(body, 4<<20)
	if err != nil {
		return nil, err
	}
	var doc struct {
		XMLName   xml.Name   `xml:"DAV: multistatus"`
		Responses []response `xml:"DAV: response"`
	}
	if err := xml.Unmarshal(data, &doc); err != nil {
		return nil, fmt.Errorf("invalid CalDAV PROPFIND response: %w", err)
	}
	return doc.Responses, nil
}

// Discover performs the read-only CalDAV settings check and returns VTODO collections.
func Discover(ctx context.Context, address, user, password string) (string, []Calendar, error) {
	c, err := openDAV(address, user, password)
	if err != nil {
		return "", nil, err
	}
	base := c.base
	findHome := func(target *url.URL) (home, principal string, err error) {
		rows, err := c.propfind(ctx, target, "0", discoverProps)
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
	calendars, err := c.calendars(ctx, collection)
	if err != nil {
		return "", nil, err
	}
	return collection.EscapedPath(), calendars, nil
}

// CalendarsAt lists VTODO calendars at a previously discovered home.
// Only an HTTP 404 means the home is no longer there.
func CalendarsAt(ctx context.Context, address, user, password, home string) ([]Calendar, bool, error) {
	c, err := openDAV(address, user, password)
	if err != nil {
		return nil, false, err
	}
	collection, err := directory(c.base, home)
	if err != nil {
		return nil, false, err
	}
	calendars, err := c.calendars(ctx, collection)
	if err == propfindStatusError(http.StatusNotFound) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	return calendars, true, nil
}

func (c *davClient) calendars(ctx context.Context, collection *url.URL) ([]Calendar, error) {
	rows, err := c.propfind(ctx, collection, "1", calendarProps)
	if err != nil {
		return nil, err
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
			if p.State != "" {
				cal.State = strings.TrimSpace(p.State)
			}
			if p.Push != nil {
				cal.Push = strings.TrimSpace(*p.Push)
			}
			if p.Tag != "" {
				cal.Tag = strings.TrimSpace(p.Tag)
			}
			if p.Token != "" {
				cal.Token = strings.TrimSpace(p.Token)
			}
		}
		if !calendar || !todo {
			continue
		}
		if cal.Tag == "" {
			cal.Tag = cal.Token
		}
		href, err := directory(collection, row.Href)
		if err != nil {
			return nil, err
		}
		cal.Href = href.EscapedPath()
		if cal.Href != collection.EscapedPath() {
			out = append(out, cal)
		}
	}
	return out, nil
}

func propOK(status string) bool {
	code := propStatusCode(status)
	return code >= 200 && code < 300
}

func propStatusCode(status string) int {
	parts := strings.Fields(status)
	if len(parts) < 2 {
		return 0
	}
	code, _ := strconv.Atoi(parts[1])
	return code
}

func safeReference(u *url.URL) bool {
	return u.User == nil && u.Opaque == "" && u.RawQuery == "" && !u.ForceQuery && u.Fragment == ""
}

func directory(base *url.URL, href string) (*url.URL, error) {
	u, err := reference(base, href)
	if err != nil {
		return nil, err
	}
	asDirectory(u)
	return u, nil
}

func reference(base *url.URL, href string) (*url.URL, error) {
	href = strings.TrimSpace(href)
	u, err := base.Parse(href)
	if err != nil || href == "" || !safeReference(u) || u.Scheme != base.Scheme || !strings.EqualFold(u.Host, base.Host) {
		return nil, errors.New("invalid or cross-origin CalDAV href")
	}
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
