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

type ObjectListing struct {
	Objects    []ObjectRef
	Tag, Token string
}

const maxObjectSize = 32 << 20

var (
	ErrUnreadableObject = errors.New("unreadable CalDAV object")
	errResponseTooLarge = errors.New("CalDAV response exceeds size limit")
)

// ListObjects reads the immediate object URLs and ETags and the collection's stamps.
func ListObjects(ctx context.Context, address, user, password, href string) (ObjectListing, error) {
	c, err := openDAV(address, user, password)
	if err != nil {
		return ObjectListing{}, err
	}
	collection, err := directory(c.base, href)
	if err != nil {
		return ObjectListing{}, err
	}
	rows, err := c.propfind(ctx, collection, "1", `<d:resourcetype/><d:getetag/>`+calendarStampProps)
	if err != nil {
		return ObjectListing{}, err
	}
	var listing ObjectListing
	var confirmed bool
	for _, row := range rows {
		if row.Status != "" && !propOK(row.Status) {
			return ObjectListing{}, errors.New("CalDAV returned an incomplete object listing")
		}
		target, err := reference(collection, row.Href)
		if err != nil {
			return ObjectListing{}, err
		}
		if strings.TrimSuffix(target.Path, "/") == strings.TrimSuffix(collection.Path, "/") {
			for _, prop := range row.Props {
				if !propOK(prop.Status) {
					continue
				}
				p := prop.Prop
				confirmed = confirmed || p.Type.Collection != nil || p.Type.Calendar != nil
				if tag := strings.TrimSpace(p.Tag); tag != "" {
					listing.Tag = tag
				}
				if token := strings.TrimSpace(p.Token); token != "" {
					listing.Token = token
				}
			}
			continue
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
			return ObjectListing{}, errors.New("CalDAV returned an incomplete object listing")
		}
		if !folder {
			listing.Objects = append(listing.Objects, ObjectRef{Href: target.EscapedPath(), ETag: etag})
		}
	}
	if !confirmed {
		return ObjectListing{}, errors.New("CalDAV did not confirm the listed calendar")
	}
	if listing.Tag == "" {
		listing.Tag = listing.Token
	}
	return listing, nil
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
