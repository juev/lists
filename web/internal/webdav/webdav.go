// Package webdav exchanges Lists files with a WebDAV collection.
package webdav

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"path"
	"strings"
	"time"
)

const propfind = `<propfind xmlns="DAV:"><prop><resourcetype/></prop></propfind>`

type Store struct {
	ctx            context.Context
	base           *url.URL
	user, password string
	client         http.Client
}

func Open(ctx context.Context, address, user, password string) (*Store, error) {
	base, err := url.Parse(strings.TrimRight(strings.TrimSpace(address), "/") + "/")
	if err != nil || base.Hostname() == "" || base.User != nil || base.RawQuery != "" ||
		base.ForceQuery || base.Fragment != "" || (base.Scheme != "https" && base.Scheme != "http") {
		return nil, errors.New("expected a WebDAV HTTP(S) collection URL without credentials, query or fragment")
	}
	return &Store{ctx: ctx, base: base, user: user, password: password, client: http.Client{
		Timeout:       120 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}, nil
}

// Matches compares the address and username stored by Rust, without retaining its password.
func (s *Store) Matches(address, user string) bool {
	base, err := url.Parse(strings.TrimRight(strings.TrimSpace(address), "/") + "/")
	return err == nil && s.base.String() == base.String() && s.user == user
}

func filePath(name string) bool {
	return name != "." && fs.ValidPath(name) && !strings.ContainsAny(name, "\\\x00%?#")
}

func (s *Store) target(name string) *url.URL {
	if name == "./" {
		return s.base
	}
	return s.base.JoinPath(name)
}

func (s *Store) request(method, name string, body io.Reader, headers map[string]string) (*http.Response, error) {
	if name != "./" && !filePath(strings.TrimSuffix(name, "/")) {
		return nil, fs.ErrInvalid
	}
	req, err := http.NewRequestWithContext(s.ctx, method, s.target(name).String(), body)
	if err != nil {
		return nil, err
	}
	for key, value := range headers {
		req.Header.Set(key, value)
	}
	if s.user != "" {
		req.SetBasicAuth(s.user, s.password)
	}
	res, err := s.client.Do(req)
	if err != nil {
		// Avoid echoing collection URLs in sync status.
		var failure *url.Error
		if errors.As(err, &failure) {
			err = failure.Err
		}
		return nil, fmt.Errorf("WebDAV %s: %w", method, err)
	}
	return res, nil
}

func statusError(method string, code int) error {
	return fmt.Errorf("WebDAV %s: HTTP %d", method, code)
}

func readBody(body io.Reader, limit int64) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(body, limit+1))
	if err == nil && int64(len(data)) > limit {
		err = errors.New("WebDAV object exceeds size limit")
	}
	return data, err
}

func (s *Store) Get(name string, limit int64) ([]byte, error) {
	res, err := s.request(http.MethodGet, name, nil, nil)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	switch res.StatusCode {
	case http.StatusOK:
		return readBody(res.Body, limit)
	case http.StatusNotFound:
		return nil, fs.ErrNotExist
	default:
		return nil, statusError(http.MethodGet, res.StatusCode)
	}
}

func (s *Store) List(dir string) ([]string, error) {
	res, err := s.request("PROPFIND", dir+"/", strings.NewReader(propfind),
		map[string]string{"Depth": "1", "Content-Type": "application/xml"})
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusNotFound {
		return nil, nil
	}
	if res.StatusCode != http.StatusMultiStatus {
		return nil, statusError("PROPFIND", res.StatusCode)
	}
	body, err := readBody(res.Body, 16<<20)
	if err != nil {
		return nil, err
	}
	var listing struct {
		XMLName xml.Name `xml:"DAV: multistatus"`
		Entries []struct {
			Href  string `xml:"DAV: href"`
			Props []struct {
				Status     string    `xml:"DAV: status"`
				Collection *struct{} `xml:"prop>resourcetype>collection"`
			} `xml:"DAV: propstat"`
		} `xml:"DAV: response"`
	}
	if err := xml.Unmarshal(body, &listing); err != nil {
		return nil, err
	}
	base := s.target(dir + "/")
	var names []string
	for _, entry := range listing.Entries {
		href, err := base.Parse(entry.Href)
		if err != nil || href.Scheme != base.Scheme || href.Host != base.Host || href.User != nil {
			continue
		}
		name, child := strings.CutPrefix(href.Path, base.Path)
		if !child || !filePath(name) || strings.Contains(name, "/") {
			continue
		}
		for _, props := range entry.Props {
			status := strings.Fields(props.Status)
			if len(status) >= 2 && status[1] == "200" && props.Collection == nil {
				names = append(names, name)
				break
			}
		}
	}
	return names, nil
}

func (s *Store) status(method, name string, body io.Reader, headers map[string]string) (int, error) {
	res, err := s.request(method, name, body, headers)
	if err != nil {
		return 0, err
	}
	return res.StatusCode, res.Body.Close()
}

func (s *Store) Remove(name string) error {
	if !filePath(name) {
		return fs.ErrInvalid
	}
	code, err := s.status(http.MethodDelete, name, nil, nil)
	if err != nil || successful(code) || code == http.StatusNotFound {
		return err
	}
	return statusError(http.MethodDelete, code)
}

// SyncDir is a no-op on WebDAV: the server acknowledges each request.
func (s *Store) SyncDir(string) error { return nil }

// Put stages a complete object, then publishes it with MOVE. Immutable
// objects can be acknowledged on retry only if their stored bytes match.
func (s *Store) Put(name string, body []byte, replace bool, beforePublish func() error) error {
	if !filePath(name) {
		return fs.ErrInvalid
	}
	if err := beforePublish(); err != nil {
		return err
	}
	if !replace {
		found, err := s.sameObject(name, body)
		if err != nil || found {
			return err
		}
	}
	part := path.Join(path.Dir(name), ".lists-"+rand.Text()+".part")
	defer s.Remove(part)
	code, err := s.putWithParents(part, body, nil)
	if err != nil {
		return err
	}
	if !successful(code) {
		return statusError(http.MethodPut, code)
	}
	if err := beforePublish(); err != nil {
		return err
	}
	overwrite := "F"
	if replace {
		overwrite = "T"
	}
	code, err = s.status("MOVE", part, nil, map[string]string{"Destination": s.target(name).String(), "Overwrite": overwrite})
	if err != nil || successful(code) {
		return err
	}
	if code == http.StatusMethodNotAllowed || code == http.StatusNotImplemented {
		// S49: a server without MOVE can still publish with a conditional PUT.
		if err := beforePublish(); err != nil {
			return err
		}
		headers := map[string]string{}
		if !replace {
			headers["If-None-Match"] = "*"
		}
		code, err = s.putWithParents(name, body, headers)
		if err != nil || successful(code) {
			return err
		}
		if code != http.StatusPreconditionFailed || replace {
			return statusError(http.MethodPut, code)
		}
	} else if code != http.StatusPreconditionFailed || replace {
		return statusError("MOVE", code)
	}
	found, err := s.sameObject(name, body)
	if err != nil || found {
		return err
	}
	return statusError("MOVE", code)
}

func (s *Store) sameObject(name string, body []byte) (bool, error) {
	current, err := s.Get(name, int64(len(body)))
	if errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if !bytes.Equal(current, body) {
		return false, fmt.Errorf("different WebDAV object already exists: %w", fs.ErrExist)
	}
	return true, nil
}

func (s *Store) putWithParents(name string, data []byte, headers map[string]string) (int, error) {
	put := func() (int, error) { return s.status(http.MethodPut, name, bytes.NewReader(data), headers) }
	code, err := put()
	parent := path.Dir(name) + "/"
	if err != nil {
		// S43: some servers close the request before reading the body.
		// Retry only if the server confirms the collection is missing.
		code, probeErr := s.status("PROPFIND", parent, strings.NewReader(propfind),
			map[string]string{"Depth": "0", "Content-Type": "application/xml"})
		if probeErr != nil || code != http.StatusNotFound {
			return 0, err
		}
	} else if code != http.StatusNotFound && code != http.StatusConflict {
		return code, nil
	}
	dirs := []string{"./"}
	if parent != "./" {
		prefix := ""
		for _, part := range strings.Split(strings.TrimSuffix(parent, "/"), "/") {
			prefix += part + "/"
			dirs = append(dirs, prefix)
		}
	}
	for _, dir := range dirs {
		_, err := s.status("MKCOL", dir, nil, nil)
		if err != nil {
			return 0, err
		}
	}
	return put()
}

func successful(code int) bool { return code >= 200 && code < 300 }
