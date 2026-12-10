package caldav

import (
	"bytes"
	"context"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

type ObjectData struct{ Body, ETag string }

type reportText struct {
	Text  string    `xml:",chardata"`
	Child *struct{} `xml:",any"`
}

type reportRow struct {
	Hrefs    []reportText `xml:"DAV: href"`
	Statuses []reportText `xml:"DAV: status"`
	Props    []struct {
		Statuses []reportText `xml:"DAV: status"`
		Values   []struct {
			ETags []reportText `xml:"DAV: getetag"`
			Data  []reportText `xml:"urn:ietf:params:xml:ns:caldav calendar-data"`
		} `xml:"DAV: prop"`
	} `xml:"DAV: propstat"`
}

type reportResult struct {
	XMLName     xml.Name     `xml:"DAV: multistatus"`
	Rows        []reportRow  `xml:"DAV: response"`
	Tokens      []reportText `xml:"DAV: sync-token"`
	Description *struct{}    `xml:"DAV: responsedescription"`
	Other       []struct{}   `xml:",any"`
}

func (c *davClient) report(ctx context.Context, collection *url.URL, depth, body string) (reportResult, int, error) {
	headers := http.Header{"Content-Type": {"application/xml; charset=utf-8"}}
	if depth != "" {
		headers.Set("Depth", depth)
	}
	r, err := c.request(ctx, "REPORT", collection, body, headers)
	if err != nil {
		return reportResult{}, 0, err
	}
	defer r.Body.Close()
	if r.StatusCode != http.StatusMultiStatus {
		return reportResult{}, r.StatusCode, nil
	}
	data, err := readLimited(r.Body, maxObjectSize)
	if err != nil {
		return reportResult{}, r.StatusCode, err
	}
	doc, err := decodeReport(data)
	return doc, r.StatusCode, err
}

func decodeReport(data []byte) (reportResult, error) {
	decoder := xml.NewDecoder(bytes.NewReader(data))
	var doc reportResult
	var complete bool
	// DecodeElement stops at the closing element. Check the surrounding
	// document before trusting a token and any deletions it accompanies.
	for {
		token, err := decoder.Token()
		if err == io.EOF && complete {
			return doc, nil
		}
		switch item := token.(type) {
		case xml.StartElement:
			if !complete {
				if err := decoder.DecodeElement(&doc, &item); err != nil {
					return reportResult{}, fmt.Errorf("invalid CalDAV REPORT response: %w", err)
				}
				complete = true
				continue
			}
		case xml.Comment, xml.ProcInst:
			continue
		case xml.CharData:
			if strings.TrimSpace(string(item)) == "" {
				continue
			}
		}
		return reportResult{}, errors.New("invalid CalDAV REPORT document")
	}
}

// SyncCollection reports an atomic delta. A false ok means the calendar
// must be listed instead; no address or token from an incomplete delta is returned.
func SyncCollection(ctx context.Context, address, user, password, href, token string) (nextToken string, changed []ObjectRef, removed []string, ok bool, err error) {
	if strings.TrimSpace(token) == "" {
		return "", nil, nil, false, nil
	}
	c, err := openDAV(address, user, password)
	if err != nil {
		return "", nil, nil, false, err
	}
	collection, err := directory(c.base, href)
	if err != nil {
		return "", nil, nil, false, err
	}
	var body strings.Builder
	body.WriteString(`<d:sync-collection xmlns:d="DAV:"><d:sync-token>`)
	xml.EscapeText(&body, []byte(token))
	body.WriteString(`</d:sync-token><d:sync-level>1</d:sync-level><d:prop><d:getetag/></d:prop></d:sync-collection>`)
	doc, status, err := c.report(ctx, collection, "0", body.String())
	if err != nil {
		return "", nil, nil, false, err
	}
	if status == http.StatusUnauthorized {
		return "", nil, nil, false, fmt.Errorf("CalDAV REPORT: HTTP %d", status)
	}
	nextToken, ok = oneReportText(doc.Tokens)
	nextToken = strings.TrimSpace(nextToken)
	if status != http.StatusMultiStatus || !ok || nextToken == "" || len(doc.Other) != 0 {
		return "", nil, nil, false, nil
	}
	seen := make(map[string]bool, len(doc.Rows))
	for _, row := range doc.Rows {
		rawHref, ok := oneReportText(row.Hrefs)
		target := reportMember(collection, rawHref)
		if !ok || target == nil || seen[target.Path] {
			return "", nil, nil, false, nil
		}
		seen[target.Path] = true
		if len(row.Statuses) != 0 {
			// A top-level 404 indicates a deletion. Failed properties do not.
			if reportStatus(row.Statuses) != http.StatusNotFound || len(row.Props) != 0 {
				return "", nil, nil, false, nil
			}
			removed = append(removed, target.EscapedPath())
			continue
		}
		etag, ok := syncETag(row)
		if !ok {
			return "", nil, nil, false, nil
		}
		changed = append(changed, ObjectRef{Href: target.EscapedPath(), ETag: etag})
	}
	return nextToken, changed, removed, true, nil
}

func syncETag(row reportRow) (string, bool) {
	// The requested property may be explicitly missing, but the row still
	// describes a changed object that needs to be read.
	if len(row.Props) != 1 || len(row.Props[0].Values) != 1 {
		return "", false
	}
	prop := row.Props[0]
	etag, ok := oneReportText(prop.Values[0].ETags)
	if !ok {
		return "", false
	}
	etag = strings.TrimSpace(etag)
	switch reportStatus(prop.Statuses) {
	case http.StatusOK:
		return etag, true
	case http.StatusNotFound:
		return "", etag == ""
	default:
		return "", false
	}
}

// Multiget returns readable objects under their original requested hrefs.
// The caller reads any omitted href separately and controls batch size.
func Multiget(ctx context.Context, address, user, password, href string, objects []ObjectRef) (map[string]ObjectData, error) {
	c, err := openDAV(address, user, password)
	if err != nil {
		return nil, err
	}
	collection, err := directory(c.base, href)
	if err != nil {
		return nil, err
	}
	var body strings.Builder
	body.WriteString(`<c:calendar-multiget xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><c:calendar-data/></d:prop>`)
	requested := make(map[string]string, len(objects))
	for _, object := range objects {
		target := reportMember(collection, object.Href)
		if target == nil {
			continue
		}
		path := target.EscapedPath()
		requested[path] = object.Href
		body.WriteString(`<d:href>`)
		xml.EscapeText(&body, []byte(path))
		body.WriteString(`</d:href>`)
	}
	if len(requested) == 0 {
		return nil, nil
	}
	body.WriteString(`</c:calendar-multiget>`)
	doc, status, err := c.report(ctx, collection, "", body.String())
	if err != nil {
		return nil, err
	}
	if status != http.StatusMultiStatus {
		return nil, fmt.Errorf("CalDAV REPORT: HTTP %d", status)
	}
	result := make(map[string]ObjectData, len(requested))
	seen := make(map[string]bool, len(requested))
	for _, row := range doc.Rows {
		rawHref, ok := oneReportText(row.Hrefs)
		target := reportMember(collection, rawHref)
		if !ok || target == nil {
			continue
		}
		original, requested := requested[target.EscapedPath()]
		if !requested {
			continue
		}
		if seen[original] {
			delete(result, original)
			continue
		}
		seen[original] = true
		if object, ok := multigetObject(row); ok {
			result[original] = object
		}
	}
	return result, nil
}

func multigetObject(row reportRow) (ObjectData, bool) {
	if len(row.Statuses) != 0 {
		return ObjectData{}, false
	}
	var tags, bodies []reportText
	for _, prop := range row.Props {
		if reportStatus(prop.Statuses) != http.StatusOK {
			continue
		}
		if len(prop.Values) != 1 {
			return ObjectData{}, false
		}
		tags = append(tags, prop.Values[0].ETags...)
		bodies = append(bodies, prop.Values[0].Data...)
	}
	body, ok := oneReportText(bodies)
	if !ok || strings.TrimSpace(body) == "" {
		return ObjectData{}, false
	}
	var etag string
	if len(tags) > 0 {
		etag, ok = oneReportText(tags)
		if !ok {
			return ObjectData{}, false
		}
	}
	return ObjectData{Body: body, ETag: strings.TrimSpace(etag)}, true
}

func oneReportText(values []reportText) (string, bool) {
	if len(values) != 1 || values[0].Child != nil {
		return "", false
	}
	return values[0].Text, true
}

func reportStatus(values []reportText) int {
	status, ok := oneReportText(values)
	fields := strings.Fields(status)
	if !ok || len(fields) < 2 || len(fields[1]) != 3 {
		return 0
	}
	if _, _, valid := http.ParseHTTPVersion(fields[0]); !valid {
		return 0
	}
	code, _ := strconv.Atoi(fields[1])
	return code
}

// reportMember allows only immediate members, preserving the original escaped
// path for requests and rejecting traversal before URL resolution can clean it.
func reportMember(collection *url.URL, href string) *url.URL {
	href = strings.TrimSpace(href)
	ref, err := url.Parse(href)
	if err != nil || strings.Contains(href, "#") || strings.ContainsAny(ref.Path, "\\\x00\r\n\t") {
		return nil
	}
	for segment := range strings.SplitSeq(ref.Path, "/") {
		if segment == "." || segment == ".." {
			return nil
		}
	}
	target, err := reference(collection, href)
	if err != nil {
		return nil
	}
	name, inside := strings.CutPrefix(target.Path, collection.Path)
	rawName, rawInside := strings.CutPrefix(target.EscapedPath(), collection.EscapedPath())
	if !inside || !rawInside || name == "" || rawName == "" || strings.Contains(name, "/") || strings.Contains(rawName, "/") {
		return nil
	}
	return target
}
