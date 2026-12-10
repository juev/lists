package caldav

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
)

var ErrConflict = errors.New("CalDAV object version conflict")

// DeleteObject requires the version of a listed object and rejects directory hrefs.
func DeleteObject(ctx context.Context, address, user, password, href, etag string) (bool, error) {
	if !StrongETag(etag) {
		return false, errors.New("CalDAV delete requires one strong ETag")
	}
	c, err := openDAV(address, user, password)
	if err != nil {
		return false, err
	}
	target, err := reference(c.base, href)
	if err != nil {
		return false, err
	}
	if strings.HasSuffix(target.Path, "/") {
		return false, errors.New("CalDAV object delete cannot target a collection")
	}
	return c.deleteVersion(ctx, target, etag)
}

func (c *davClient) deleteVersion(ctx context.Context, target *url.URL, etag string) (bool, error) {
	r, err := c.request(ctx, http.MethodDelete, target, "", http.Header{"If-Match": {etag}})
	if err != nil {
		return false, err
	}
	defer r.Body.Close()
	switch r.StatusCode {
	case http.StatusOK, http.StatusNoContent:
		return true, nil
	case http.StatusNotFound:
		return false, nil
	case http.StatusPreconditionFailed:
		return false, ErrConflict
	default:
		return false, fmt.Errorf("CalDAV DELETE: HTTP %d", r.StatusCode)
	}
}

// PutObject creates an absent object or replaces the version identified by a strong ETag.
func PutObject(ctx context.Context, address, user, password, href, etag, body string) (string, error) {
	if len(body) == 0 || len(body) > maxObjectSize {
		return "", errors.New("CalDAV PUT body is empty or exceeds size limit")
	}
	headers := http.Header{"Content-Type": {"text/calendar; charset=utf-8"}}
	if etag == "" {
		headers.Set("If-None-Match", "*")
	} else if !StrongETag(etag) {
		return "", errors.New("CalDAV update requires one strong ETag")
	} else {
		headers.Set("If-Match", etag)
	}
	c, err := openDAV(address, user, password)
	if err != nil {
		return "", err
	}
	target, err := reference(c.base, href)
	if err != nil {
		return "", err
	}
	r, err := c.request(ctx, http.MethodPut, target, body, headers)
	if err != nil {
		return "", err
	}
	defer r.Body.Close()
	switch r.StatusCode {
	case http.StatusOK, http.StatusCreated, http.StatusNoContent:
		return r.Header.Get("ETag"), nil
	case http.StatusPreconditionFailed:
		return "", ErrConflict
	default:
		return "", fmt.Errorf("CalDAV PUT: HTTP %d", r.StatusCode)
	}
}

// StrongETag reports whether tag can be used as an If-Match precondition.
func StrongETag(tag string) bool {
	if len(tag) < 2 || tag[0] != '"' || tag[len(tag)-1] != '"' {
		return false
	}
	for i := 1; i < len(tag)-1; i++ {
		if tag[i] <= ' ' || tag[i] == '"' || tag[i] == 0x7f {
			return false
		}
	}
	return true
}
