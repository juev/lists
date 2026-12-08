package caldav

import (
	"context"
	"errors"
	"fmt"
	"net/http"
)

var ErrConflict = errors.New("CalDAV object version conflict")

// PutObject creates an absent object or replaces the version identified by a strong ETag.
func PutObject(ctx context.Context, address, user, password, href, etag, body string) (string, error) {
	if len(body) == 0 || len(body) > maxObjectSize {
		return "", errors.New("CalDAV PUT body is empty or exceeds size limit")
	}
	headers := http.Header{"Content-Type": {"text/calendar; charset=utf-8"}}
	if etag == "" {
		headers.Set("If-None-Match", "*")
	} else if !strongETag(etag) {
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

func strongETag(tag string) bool {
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
