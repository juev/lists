package caldav

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"strings"
	"unicode/utf8"
)

type ObjectRef struct{ Href, ETag string }

const maxObjectSize = 32 << 20

var (
	ErrUnreadableObject = errors.New("unreadable CalDAV object")
	errResponseTooLarge = errors.New("CalDAV response exceeds size limit")
)

// CollectionMissing distinguishes an explicit 404 from failed listing or access.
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
	r, err := c.request(ctx, "PROPFIND", target, body, http.Header{"Depth": {"0"}, "Content-Type": {"application/xml; charset=utf-8"}})
	if err != nil {
		return false, err
	}
	defer r.Body.Close()
	switch r.StatusCode {
	case http.StatusMultiStatus:
		return false, nil
	case http.StatusNotFound:
		return true, nil
	default:
		return false, fmt.Errorf("CalDAV collection check: HTTP %d", r.StatusCode)
	}
}

// ListObjects reads the immediate object URLs and ETags without classifying their contents.
func ListObjects(ctx context.Context, address, user, password, href string) ([]ObjectRef, error) {
	c, err := openDAV(address, user, password)
	if err != nil {
		return nil, err
	}
	collection, err := directory(c.base, href)
	if err != nil {
		return nil, err
	}
	rows, err := c.propfind(ctx, collection, "1", `<d:resourcetype/><d:getetag/>`)
	if err != nil {
		return nil, err
	}
	var out []ObjectRef
	for _, row := range rows {
		if row.Status != "" && !propOK(row.Status) {
			return nil, errors.New("CalDAV returned an incomplete object listing")
		}
		target, err := reference(collection, row.Href)
		if err != nil {
			return nil, err
		}
		name, inside := strings.CutPrefix(target.Path, collection.Path)
		if !inside || name == "" || strings.Contains(name, "/") {
			continue
		}
		var etag string
		var folder, readable bool
		for _, p := range row.Props {
			if propOK(p.Status) {
				readable = true
				folder = folder || p.Prop.Type.Collection != nil
				if p.Prop.ETag != "" {
					etag = strings.TrimSpace(p.Prop.ETag)
				}
			}
		}
		if !readable {
			return nil, errors.New("CalDAV returned an incomplete object listing")
		}
		if !folder {
			out = append(out, ObjectRef{Href: target.EscapedPath(), ETag: etag})
		}
	}
	return out, nil
}

// GetObject returns one bounded iCalendar body and the ETag of that response.
func GetObject(ctx context.Context, address, user, password, href string) (string, string, error) {
	c, err := openDAV(address, user, password)
	if err != nil {
		return "", "", err
	}
	target, err := reference(c.base, href)
	if err != nil {
		return "", "", err
	}
	r, err := c.request(ctx, http.MethodGet, target, "", nil)
	if err != nil {
		return "", "", err
	}
	defer r.Body.Close()
	switch r.StatusCode {
	case http.StatusNotFound:
		return "", "", fs.ErrNotExist
	case http.StatusOK:
	default:
		return "", "", fmt.Errorf("CalDAV GET: HTTP %d", r.StatusCode)
	}
	etag := r.Header.Get("ETag")
	data, err := readLimited(r.Body, maxObjectSize)
	if err != nil {
		if errors.Is(err, errResponseTooLarge) {
			return "", etag, errors.Join(ErrUnreadableObject, err)
		}
		return "", etag, err
	}
	if !utf8.Valid(data) {
		return "", etag, fmt.Errorf("%w: invalid UTF-8", ErrUnreadableObject)
	}
	return string(data), etag, nil
}

func readLimited(body io.Reader, limit int64) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(body, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > limit {
		return nil, errResponseTooLarge
	}
	return data, nil
}
